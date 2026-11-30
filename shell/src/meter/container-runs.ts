// The container_runs rows (migration 0015; design-v3 1.7, 11.5): one row for
// each container a run's step starts, from which the owner-cost meter counts
// container seconds by size (meter.ts). The `Run` object writes them around
// its container (src/objects/run.ts step); the every-minute cron closes any
// a step left open.
//
//   recordContainerStart(db, start, at) -> id     just before the container starts
//   recordContainerStop(db, row, at)              just after it is stopped
//   readContainerRuns(db, window, userId?) -> ContainerRunRow[]
//   readImageCheckRuns(db, window) -> ImageCheckRuns   the image checks' containers, which no account has
//   endStrandedContainerRuns(db, endInRun) -> SweepResult | undefined
//
// A row opens before `container.start` and closes after `destroy` resolves,
// so its time holds the container's whole billed life: the meter counts more
// than Cloudflare bills, never less. A row that cannot be written stops the
// step before its container starts, so no container runs unmetered. One run
// has at most one open row: a start first closes any earlier row of the same
// run left open, whose container the start then stops (startAgent).
//
// A row is left open only when its step's object ended mid-step (a deploy,
// a crash) or the write that closes it failed. Every minute the cron lists
// the open rows and asks each one's `Run` object to end it
// (`Run.endStrandedContainerRun`): one with a step in its container now
// keeps it open; any other stops a container still running for no step and
// closes the row at that moment. So a stranded row over-counts by at most
// about a minute, and never grows for ever.

import type { MeterWindow, ContainerRunRow } from "./meter";

export interface ContainerRunStart {
  userId: string;
  runId: string;
  // The container's instance type, e.g. basic, or standard-1 for a run with
  // Chrome.
  size: string;
  // The site's main domain the run works on, or none (the column's default).
  site?: string;
}

export interface OpenContainerRun {
  id: number;
  userId: string;
  runId: string;
}

export async function recordContainerStart(db: D1Database, start: ContainerRunStart, at: Date): Promise<number> {
  const when = at.toISOString();
  const [, inserted] = await db.batch<{ id: number }>([
    db.prepare("UPDATE container_runs SET ended_at = max(started_at, ?3) WHERE user_id = ?1 AND run_id = ?2 AND ended_at IS NULL").bind(start.userId, start.runId, when),
    db.prepare("INSERT INTO container_runs (user_id, run_id, size, site, started_at) VALUES (?1, ?2, ?3, ?5, ?4) RETURNING id").bind(start.userId, start.runId, start.size, when, start.site ?? "none"),
  ]);
  const id = inserted?.results[0]?.id;
  if (typeof id !== "number") throw new Error("the meter's container run row was not written");
  return id;
}

// Closes the row once; a row already closed is left as it is.
export async function recordContainerStop(db: D1Database, row: OpenContainerRun, at: Date): Promise<void> {
  await db
    .prepare("UPDATE container_runs SET ended_at = max(started_at, ?4) WHERE id = ?1 AND user_id = ?2 AND run_id = ?3 AND ended_at IS NULL")
    .bind(row.id, row.userId, row.runId, at.toISOString())
    .run();
}

const ROW = "user_id AS userId, site, size, started_at AS startedAt, ended_at AS endedAt";

// Every row whose time falls in the window, one account's or all of them.
export async function readContainerRuns(db: D1Database, window: MeterWindow, userId?: string): Promise<ContainerRunRow[]> {
  const inWindow = "started_at < ?1 AND (ended_at IS NULL OR ended_at > ?2)";
  const statement =
    userId === undefined
      ? db.prepare(`SELECT ${ROW} FROM container_runs WHERE ${inWindow} ORDER BY id`).bind(window.to.toISOString(), window.from.toISOString())
      : db.prepare(`SELECT ${ROW} FROM container_runs WHERE user_id = ?3 AND ${inWindow} ORDER BY id`).bind(window.to.toISOString(), window.from.toISOString(), userId);
  return (await statement.all<ContainerRunRow>()).results;
}

// The agent image's live checks (migration 0018, src/agent/image-checks.ts)
// start containers too, in check runs that belong to no account: each
// finished check is a basic container from its start to its end, an
// over-count, since the time around the container is included. A check that
// has not finished (still running, or its Worker ended mid-check) has no end
// to count to, so it is only counted in `unfinished`, in the month it started.
export interface ImageCheckRuns {
  rows: ContainerRunRow[];
  unfinished: number;
}

export async function readImageCheckRuns(db: D1Database, window: MeterWindow, size: string): Promise<ImageCheckRuns> {
  const { results } = await db
    .prepare("SELECT started_at AS startedAt, done_at AS doneAt FROM agent_image_checks WHERE started_at IS NOT NULL AND started_at < ?1 AND (done_at > ?2 OR (done_at IS NULL AND started_at >= ?2)) ORDER BY id")
    .bind(window.to.toISOString(), window.from.toISOString())
    .all<{ startedAt: string; doneAt: string | null }>();
  const finished = results.filter((r) => r.doneAt !== null);
  return {
    rows: finished.map((r) => ({ userId: "", site: "none", size, startedAt: r.startedAt, endedAt: r.doneAt })),
    unfinished: results.length - finished.length,
  };
}

export const listOpenContainerRuns = async (db: D1Database): Promise<OpenContainerRun[]> =>
  (await db.prepare("SELECT id, user_id AS userId, run_id AS runId FROM container_runs WHERE ended_at IS NULL ORDER BY id").all<OpenContainerRun>()).results;

// What a run's object did with one of its open rows.
export type StrandedEnd = "stepping" | "ended";

export interface SweepResult {
  ended: number[];
  stepping: number[];
  failed: Array<{ id: number; error: string }>;
}

// The every-minute sweep: each open row is ended by its own run's object.
// Undefined when no row is open, after one read and no write.
export async function endStrandedContainerRuns(db: D1Database, endInRun: (open: OpenContainerRun) => Promise<StrandedEnd>): Promise<SweepResult | undefined> {
  const open = await listOpenContainerRuns(db);
  if (!open.length) return undefined;
  // Each row on its own: one that throws, even before its first await, fails only itself.
  const settled = await Promise.allSettled(open.map(async (o) => endInRun(o)));
  const result: SweepResult = { ended: [], stepping: [], failed: [] };
  settled.forEach((s, i) => {
    const { id } = open[i]!;
    if (s.status === "rejected") result.failed.push({ id, error: s.reason instanceof Error ? s.reason.message : String(s.reason) });
    else result[s.value].push(id);
  });
  return result;
}
