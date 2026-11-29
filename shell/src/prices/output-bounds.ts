// How many of the current snapshot's figures bound a model's output, read
// only, for Admin · Price table (prices/page.ts): T118 bounds a call whose
// reply carried no usage and whose request set no cap by the most output its
// model's hosts can give, from its figure (`maxOutput`, tiers.ts), else by
// its context window (providers/openrouter.ts unreadBound).
//
//   outputBoundsOf(figures, catalog, hostReads) -> OutputBounds   the count, and why each other figure has none
//   readOutputBounds(db) -> OutputBounds | undefined               the same, for the current snapshot

import type { OpenRouterCatalog } from "./openrouter";
import { currentSnapshot, readFigures, readHostReads, readStoredCatalog, type HostReads, type StoredFigure } from "./store";
import { underCurrentRules } from "./tiers";

// Why a figure gives no most output:
// - `free`: a free model's, whose hosts are not read (its calls cost $0);
// - `waiting`: its hosts wait for the background read (host-reads.ts), or it
//   was worked out under other rules and is read again at the next run;
// - `unread`: its endpoints list could not be read, and is tried again at
//   the next refresh;
// - `context_window`: some host lists no `max_completion_tokens`, so its
//   calls are bounded by its context window instead;
// - `neither`: OpenRouter gives neither, so a call's output is only what
//   its reply carried.
export type NoBoundReason = "free" | "waiting" | "unread" | "context_window" | "neither";

export const NO_BOUND_REASONS: Record<NoBoundReason, string> = {
  free: "free model: its hosts are not read, and its calls cost $0",
  waiting: "still waiting to be read",
  unread: "its endpoints list could not be read; read again at the next refresh",
  context_window: "not every host lists its most output; bounded by its context window instead",
  neither: "OpenRouter gives neither a most output for every host nor a context window",
};

export interface OutputBounds {
  total: number;
  bound: number;
  // Each figure with no most output, by model, and why.
  without: Array<{ model: string; reason: NoBoundReason }>;
}

const reasonOf = (f: StoredFigure, contextLength: Map<string, number>, hostReads: HostReads | undefined): NoBoundReason => {
  if (f.free) return "free";
  if (!underCurrentRules(f)) return "waiting";
  if (f.basis === "unread") return hostReads && hostReads.finishedAt === undefined && f.readAt <= hostReads.queuedAt ? "waiting" : "unread";
  return contextLength.has(f.model) ? "context_window" : "neither";
};

export function outputBoundsOf(figures: readonly StoredFigure[], catalog: OpenRouterCatalog | undefined, hostReads: HostReads | undefined): OutputBounds {
  const contextLength = new Map((catalog?.models ?? []).flatMap((m) => (m.contextLength ? [[m.id, m.contextLength] as const] : [])));
  const bound = figures.filter((f) => f.maxOutput !== undefined && underCurrentRules(f));
  const without = figures
    .filter((f) => !bound.includes(f))
    .map((f) => ({ model: f.model, reason: reasonOf(f, contextLength, hostReads) }))
    .sort((a, b) => (a.model < b.model ? -1 : 1));
  return { total: figures.length, bound: bound.length, without };
}

export async function readOutputBounds(db: D1Database): Promise<OutputBounds | undefined> {
  const snapshot = await currentSnapshot(db);
  if (!snapshot) return undefined;
  const [figures, catalog, hostReads] = await Promise.all([readFigures(db, snapshot.id), readStoredCatalog(db, snapshot.id), readHostReads(db, snapshot.id)]);
  return outputBoundsOf(figures, catalog, hostReads);
}
