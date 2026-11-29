// The daily refresh, and Refresh model list: read the price source, merge,
// and store a dated snapshot beside the previous ones. Rules (design-v3 1.3):
// - A source that fails keeps its rows from the last snapshot, with their own
//   date read, marked stale; nothing is guessed in their place, and a
//   refresh-failed alert is raised. OpenRouter's model list read with them
//   is kept from the last snapshot too.
// - A source that answers stores what it lists, however many rows: a model no
//   longer listed has no price yet. Each source's result counts the rows
//   added and dropped against the previous snapshot.
// - Two listings giving one row different prices keep the higher price,
//   flagged, with a sources-disagree alert.
//
// The one source is OpenRouter's models API (src/prices/openrouter.ts), which
// also gives the model list each user chooses from.
//
// Strength (src/prices/tiers.ts) needs each tiered model's hosts, from its
// endpoints list: about 290 more reads, one per model, six at a time. The
// daily refresh reads every model's (a Cron Trigger has 15 minutes and, on
// Workers Paid, 10,000 subrequests,
// https://developers.cloudflare.com/workers/platform/limits/, read
// 2026-11-28). Refresh model list, which the user waits on, needs only the
// models that are new, whose headline price changed or whose hosts were last
// not read; every other model keeps its last figure. It reads them while the
// user waits only when they are at most HOST_READS_NOW; with more (the first
// Refresh after a release, when no figure is stored yet), it reads none, stores
// those models at their headline price, and leaves their hosts to the
// background read (src/prices/host-reads.ts), a Cron Trigger that reads a
// fixed batch of them each minute and stores their figures beside this same
// snapshot. A Refresh never reads
// hundreds of lists inside one request: at the live walk's pace (2026-11-28)
// that ran past a minute, and Cloudflare's proxy ends a request at 100 s.
// A list that cannot be read gives the model its headline price. The daily
// refresh also works out the month's lines, once, at the month's first good
// read; a refresh before any month has lines works them out then, unless
// hosts are left waiting (the lines are drawn from host figures, and the
// background read draws them), and none ever replaces a month's.
//
// A figure is carried forward only when it was worked out under the current
// figure rules (tiers.ts FIGURE_RULES). One under older rules (after a
// release that changes them, every figure the previous Worker stored, none
// with its most output) is never carried: like a new model's, it is read now
// or, with more than HOST_READS_NOW to read, stands at its headline price,
// marked unread, until the background read reads it. The every-minute run
// takes that fresh snapshot by itself at its first tick after such a release
// (host-reads.ts), so no figure waits for Refresh or the daily refresh.
//
// Every refresh, whoever calls it, holds the one refresh lease (migration
// 0023) while it reads and writes: a refresh that finds it held reads and
// writes nothing and says so (`busy`), so two never overlap and no two write
// a snapshot from the same read.

import { HOST_READS_AT_ONCE, readAllHosts, readOpenRouter } from "./openrouter";
import { headlineFigure, headlineFigures, headlinePrices, linesOver, strengthKey, tieredModels } from "./strength";
import { addAlert, currentSnapshot, readFigures, readHostReads, readLatestLines, readSnapshotRows, readStoredCatalog, writeSnapshot, type StoredFigure } from "./store";
import { figureOf, underCurrentRules, type Lines } from "./tiers";
import { rowKey, type PriceRow, type SourceId, type SourceResult } from "./types";

export function mergeRows(rows: PriceRow[]): { rows: PriceRow[]; disagreements: string[] } {
  const byKey = new Map<string, PriceRow>();
  // Every price seen for each disagreeing row, so the alert names each row once.
  const disagreeing = new Map<string, { row: PriceRow; prices: Set<number> }>();
  for (const row of rows) {
    const key = rowKey(row);
    const seen = byKey.get(key);
    if (!seen) {
      byKey.set(key, row);
      continue;
    }
    if (seen.usdPerMTok !== row.usdPerMTok) {
      const entry = disagreeing.get(key) ?? { row, prices: new Set([seen.usdPerMTok]) };
      entry.prices.add(row.usdPerMTok);
      disagreeing.set(key, entry);
      const higher = row.usdPerMTok > seen.usdPerMTok ? row : seen;
      byKey.set(key, { ...higher, disagreement: true });
    }
  }
  const disagreements = [...disagreeing.values()].map(
    ({ row, prices }) =>
      `${row.provider} ${row.model} ${row.deployment} ${row.region} ${row.tokenKind}${row.batch ? " batch" : ""}${row.longPrompt ? " long prompt" : ""}: ${[...prices].sort((a, b) => a - b).join(" vs ")}`,
  );
  return { rows: [...byKey.values()], disagreements };
}

// The most endpoints lists Refresh model list reads while the user waits:
// five rounds of HOST_READS_AT_ONCE, a few seconds even at the live walk's
// pace, against the minute and more of about 280.
export const HOST_READS_NOW = 5 * HOST_READS_AT_ONCE;

export interface RefreshInput {
  db: D1Database;
  fetcher: typeof fetch;
  now: Date;
  // The daily refresh (the Cron Trigger), not Refresh model list.
  daily?: boolean;
  // Refresh model list: the most endpoints lists to read now (HOST_READS_NOW).
  // With more needed, none is read, and they are left for the background read.
  hostReadsNow?: number;
  // The pause before a busy endpoints list is read again.
  hostRetryPauseMs?: number;
}

// The figures for a snapshot of `rows` (src/prices/strength.ts), and how
// many models' hosts are left for the background read. `previous`: the last
// snapshot's figures; `before`: its headline prices.
async function figuresFor(
  input: RefreshInput,
  rows: PriceRow[],
  catalog: Parameters<typeof tieredModels>[1],
  previous: Map<string, StoredFigure>,
  before: Map<string, { input: number; output: number }>,
): Promise<{ figures: StoredFigure[]; waiting: number }> {
  const readAt = input.now.toISOString();
  const targets = tieredModels(rows, catalog);
  // A figure carried forward: read, under the current rules, at the same
  // headline price. One under older rules is read again like a new model's.
  const kept = (t: (typeof targets)[number]): StoredFigure | undefined => {
    if (input.daily) return undefined;
    const p = previous.get(strengthKey(t));
    const b = before.get(strengthKey(t));
    const holds = b !== undefined && b.input === t.headline.input && b.output === t.headline.output;
    return p && underCurrentRules(p) && p.basis !== "unread" && holds ? p : undefined;
  };
  const needed = targets.filter((t) => !t.free && !kept(t));
  const waiting = input.hostReadsNow !== undefined && needed.length > input.hostReadsNow ? needed.length : 0;
  const toRead = waiting ? [] : needed;
  const hosts = await readAllHosts(input.fetcher, toRead.map((t) => t.model), input.hostRetryPauseMs);
  const figures = targets.map((t) => {
    if (t.free) return headlineFigure(t, readAt);
    const k = kept(t);
    if (k) return k;
    const read = hosts.get(t.model);
    return read ? { provider: t.provider, model: t.model, free: false, ...figureOf(read, t.headline, readAt) } : headlineFigure(t, readAt);
  });
  return { figures, waiting };
}

// Figures with the paid ones still at the headline counted as waiting.
const withWaiting = (figures: StoredFigure[]): { figures: StoredFigure[]; waiting: number } => ({ figures, waiting: figures.filter((f) => !f.free && f.basis === "unread").length });

// When OpenRouter's list cannot be read, the last snapshot's figures, but
// each one under older rules at its headline price from the kept `rows`, so
// it waits for its hosts like a new model's; then every paid figure at the
// headline waits. Otherwise, whatever of them waited still waits
// (`lastWaits`).
function figuresKept(
  previous: StoredFigure[],
  rows: PriceRow[],
  catalog: Parameters<typeof tieredModels>[1],
  readAt: string,
  lastWaits: boolean,
): { figures: StoredFigure[]; waiting: number } {
  if (previous.every(underCurrentRules)) return lastWaits ? withWaiting(previous) : { figures: previous, waiting: 0 };
  const headline = new Map(headlineFigures(rows, catalog, readAt).map((f) => [strengthKey(f), f]));
  return withWaiting(previous.flatMap((f) => (underCurrentRules(f) ? [f] : headline.has(strengthKey(f)) ? [headline.get(strengthKey(f))!] : [])));
}

// How long a refresh holds the lease: a Cron Trigger's longest run, so a
// refresh that stopped without letting go is taken over only once it cannot
// be still running.
export const REFRESH_LEASE_MS = 15 * 60_000;

// What a refresh did: the snapshot it stored, each source's result and how
// many models' hosts it left for the background read; or `busy`, when
// another refresh held the lease, and it read and wrote nothing.
export type RefreshOutcome = { busy: false; snapshotId: number; results: SourceResult[]; hostsWaiting: number } | { busy: true };

// Takes the one lease every refresh holds while it runs (migration 0023),
// unless another refresh holds it: true when taken.
async function takeRefreshLease(db: D1Database, holder: string, now: Date): Promise<boolean> {
  const { meta } = await db
    .prepare(
      `INSERT INTO price_refresh_lease (id, holder, taken_at) VALUES (1, ?1, ?2)
       ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, taken_at = excluded.taken_at WHERE price_refresh_lease.taken_at < ?3`,
    )
    .bind(holder, now.toISOString(), new Date(now.getTime() - REFRESH_LEASE_MS).toISOString())
    .run();
  return meta.changes > 0;
}

// Every refresh, from whichever caller (the daily Cron Trigger, Refresh
// model list, the every-minute run after a release that changes the figure
// rules), runs inside the one lease: two never overlap, and no two write a
// snapshot from the same read.
export async function refreshPrices(input: RefreshInput): Promise<RefreshOutcome> {
  const holder = crypto.randomUUID();
  if (!(await takeRefreshLease(input.db, holder, input.now))) return { busy: true };
  try {
    return { busy: false, ...(await refreshUnderLease(input)) };
  } finally {
    // A lease not let go is over in REFRESH_LEASE_MS all the same.
    await input.db
      .prepare("DELETE FROM price_refresh_lease WHERE holder = ?")
      .bind(holder)
      .run()
      .catch((error: unknown) => console.warn(`price refresh: could not let go of the lease: ${error instanceof Error ? error.message : String(error)}`));
  }
}

async function refreshUnderLease(input: RefreshInput): Promise<{ snapshotId: number; results: SourceResult[]; hostsWaiting: number }> {
  const { db, fetcher, now } = input;
  const { read, catalog: catalogRead } = await readOpenRouter(fetcher, now);
  const reads = [read];

  const last = await currentSnapshot(db);
  const lastRows = last ? await readSnapshotRows(db, last.id) : [];
  const lastBySource = (source: SourceId) => lastRows.filter((r) => r.source === source);

  const rows: PriceRow[] = [];
  const outcomes: Array<Omit<SourceResult, "added" | "dropped">> = [];
  for (const r of reads) {
    if (r.ok) {
      rows.push(...r.rows);
      outcomes.push({ source: r.source, ok: true, rows: r.rows.length, unmapped: r.unmapped });
    } else {
      const previous = lastBySource(r.source);
      rows.push(...previous.map((p) => ({ ...p, stale: true })));
      outcomes.push({ source: r.source, ok: false, rows: previous.length, unmapped: 0, error: r.error });
    }
  }

  const merged = mergeRows(rows);
  const keysOf = (source: SourceId, from: PriceRow[]) => new Set(from.filter((r) => r.source === source).map(rowKey));
  const results: SourceResult[] = outcomes.map((r) => {
    const after = keysOf(r.source, merged.rows);
    const before = keysOf(r.source, lastRows);
    return {
      ...r,
      added: [...after].filter((k) => !before.has(k)).length,
      dropped: [...before].filter((k) => !after.has(k)).length,
    };
  });
  const failed = results.filter((r) => !r.ok);
  const catalog = catalogRead ?? (last ? await readStoredCatalog(db, last.id) : undefined);
  // A failed read keeps the last snapshot's figures with its rows.
  const previous = last ? await readFigures(db, last.id) : [];
  // A failed read keeps whatever of them still waited for its hosts waiting,
  // and sends those under older rules back to wait (figuresKept); with no
  // figures to keep (a snapshot the previous Worker wrote), every paid
  // model's hosts wait.
  const lastReads = last && !read.ok ? await readHostReads(db, last.id) : undefined;
  const lastWaits = lastReads !== undefined && lastReads.finishedAt === undefined;
  const { figures, waiting } = read.ok
    ? await figuresFor(input, merged.rows, catalog, new Map(previous.map((f) => [strengthKey(f), f])), headlinePrices(lastRows))
    : previous.length
      ? figuresKept(previous, merged.rows, catalog, now.toISOString(), lastWaits)
      : withWaiting(headlineFigures(merged.rows, catalog, now.toISOString()));
  const latestLines = await readLatestLines(db);
  const lines: Lines | undefined =
    read.ok && !waiting && (!latestLines || (input.daily && latestLines.month < now.toISOString().slice(0, 7))) ? linesOver(figures, now) : undefined;
  let snapshotId: number;
  try {
    snapshotId = await writeSnapshot(db, {
      takenAt: now.toISOString(),
      status: failed.length ? "partial" : "good",
      results,
      rows: merged.rows,
      catalog,
      figures,
      ...(lines ? { lines } : {}),
      ...(waiting ? { hostsWaiting: waiting } : {}),
    });
  } catch (error) {
    const detail = `could not store the snapshot, the previous one stays current: ${error instanceof Error ? error.message : String(error)}`;
    console.warn(`price refresh failed: ${detail}`);
    await addAlert(db, now, "refresh_failed", detail);
    throw error;
  }
  for (const f of failed) {
    const detail =
      `${f.source}: ${f.error}. ` +
      (catalog ? `OpenRouter's model list read ${catalog.readAt} stays in use, its prices marked stale.` : "Until the first good read, no model can be chosen.");
    console.warn(`price refresh failed: ${detail}`);
    await addAlert(db, now, "refresh_failed", detail);
  }
  if (merged.disagreements.length) {
    const detail = `${merged.disagreements.length} rows: ${merged.disagreements.slice(0, 20).join("; ")}`;
    console.warn(`price sources disagree: ${detail}`);
    await addAlert(db, now, "sources_disagree", detail);
  }
  return { snapshotId, results, hostsWaiting: waiting };
}
