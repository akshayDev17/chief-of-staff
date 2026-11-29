// Each call checked against the provider's own record of it (T118; design-v3
// 1.7, Record B). Every ledger row with the provider's ID for its call gets a
// pending check, written with the row (ledger.ts writeLedgerRow). The
// every-minute Cron Trigger (src/index.ts) takes the checks that are due,
// reads each call's record with that user's own key (OpenRouter's
// `GET /api/v1/generation`, plugin.ts readCallRecord), and records what it
// found:
//
// - `agrees`: every figure the record holds equals the row's: every input
//   token, the output tokens, the cache reads, the reasoning tokens, and the
//   cost within OpenRouter's rounding (COST_ROUNDING_USD). The record has no
//   cache-write count, so cache writes are checked only within every input
//   token;
// - `differs`: one or more do not; each is kept as [the row's, OpenRouter's];
// - `corrected`: as `differs`, with OpenRouter's cost above the row's, so the
//   row now holds OpenRouter's cost (`cost_source` 'reported'), and the
//   monthly budget counts what OpenRouter billed; the check keeps the row's
//   figures as they were;
// - `filled`: the reply carried no usage (`usage_source` 'none', costed at
//   list price as an upper bound), so the row now holds the record's tokens
//   and cost (`usage_source` 'generation', `cost_source` 'reported'), and the
//   check keeps the estimate it replaced. The monthly budget then counts what
//   OpenRouter billed;
// - `missing` or `failed`: OpenRouter still had no record of the call, or the
//   app could not ask (no key, a refusal, no answer), after the last attempt
//   (RETRY_AFTER_MS). A row still estimated stays at its upper bound, or, when
//   its output was not bounded (`output_unbounded`), at its estimate.
//
//   checkDueCalls(db, readPlugins, now, limit?) -> CheckTick
//   compareWithRecord(row, record) -> differences
//   readMonthChecks(db, userId, now) -> MonthChecks        Models › Usage
//   readKeySpend(db, userId, since) -> KeySpend           Models › Usage
//   readRunCalls(db, userId, runId) -> RunCall[]          Admin · Usage check
//
// No prompt, reply or key is stored; the key lives only for the request.

import { readConnection } from "./connections";
import { monthStart } from "./ledger";
import { ProviderRefusal, type CallRecord, type PluginRegistry } from "./plugin";

export type CheckState = "pending" | "agrees" | "differs" | "corrected" | "filled" | "missing" | "failed";

// After each attempt that found no record or could not ask, the wait before
// the next; once they are used up the check ends `missing` or `failed`. With
// the first try 30 seconds after the call (ledger.ts FIRST_CHECK_AFTER_MS),
// six tries over about 14 hours.
export const RETRY_AFTER_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 12 * 3_600_000];

// Two costs within half a micro-dollar are the same cost: OpenRouter's
// replies report costs to that precision (the ledger holds figures such as
// 4.125e-07, test/fixtures/usage-gap-live.json), and its pages state no
// rounding rule.
export const COST_ROUNDING_USD = 0.000_000_5;

// The checks one tick takes at most: each is one request to OpenRouter.
export const CHECKS_PER_TICK = 25;

// The figures of one ledger row that its provider's record can confirm.
export interface RowFigures {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

export type Differences = Record<string, [number, number]>;

// Each figure of the row that differs from the provider's record, as [the
// row's, the record's]; empty when every one agrees.
export function compareWithRecord(row: RowFigures, record: CallRecord): Differences {
  const out: Differences = {};
  const prompt = row.inputTokens + row.cachedInputTokens + row.cacheWriteTokens + row.cacheWrite1hTokens;
  const tokens: Array<[string, number, number]> = [
    ["prompt_tokens", prompt, record.promptTokens],
    ["completion_tokens", row.outputTokens, record.completionTokens],
    ["cached_tokens", row.cachedInputTokens, record.cachedTokens],
    ["reasoning_tokens", row.reasoningTokens, record.reasoningTokens],
  ];
  for (const [name, ours, theirs] of tokens) if (ours !== theirs) out[name] = [ours, theirs];
  if (Math.abs(row.costUsd - record.costUsd) > COST_ROUNDING_USD) out.cost_usd = [row.costUsd, record.costUsd];
  return out;
}

interface DueRow {
  call_id: number;
  user_id: string;
  attempts: number;
  provider: string;
  provider_call_id: string;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_usd: number;
  usage_source: string | null;
}

const figuresOf = (r: DueRow): RowFigures => ({
  inputTokens: r.input_tokens,
  cachedInputTokens: r.cached_input_tokens,
  cacheWriteTokens: r.cache_write_tokens,
  cacheWrite1hTokens: r.cache_write_1h_tokens,
  outputTokens: r.output_tokens,
  reasoningTokens: r.reasoning_tokens,
  costUsd: r.cost_usd,
});

export interface CheckTick {
  checked: number;
  states: Partial<Record<CheckState, number>>;
}

// What one attempt found: the record, none yet, or why the app could not ask.
type Found = { record: CallRecord } | { none: true } | { error: string };

// A refusal in the provider's own terms; never an error's own text, which
// may quote the connection.
const refusalText = (e: ProviderRefusal): string => `${e.refusal.step} ${e.refusal.status} ${e.refusal.errorName}`.trim();

async function readRecord(db: D1Database, plugins: PluginRegistry, row: DueRow, credentials: Map<string, Promise<unknown>>): Promise<Found> {
  const plugin = plugins[row.provider as keyof PluginRegistry];
  if (!plugin?.readCallRecord) return { error: `the ${row.provider} plug-in reads no call records` };
  const key = `${row.user_id} ${row.provider}`;
  if (!credentials.has(key)) {
    credentials.set(
      key,
      (async () => {
        const connection = await readConnection(db, row.user_id, plugin.provider);
        if (!connection) throw new Error("not connected");
        return plugin.mintCredential(connection, { userId: row.user_id });
      })(),
    );
  }
  let credential: unknown;
  try {
    credential = await credentials.get(key)!;
  } catch (e) {
    if (e instanceof ProviderRefusal) return { error: refusalText(e) };
    return { error: e instanceof Error && e.message === "not connected" ? "not connected" : "no credential" };
  }
  try {
    const record = await plugin.readCallRecord(credential, row.provider_call_id);
    return record ? { record } : { none: true };
  } catch (e) {
    if (e instanceof ProviderRefusal) return { error: refusalText(e) };
    return { error: e instanceof Error && e.name === "TimeoutError" ? "generation request timed out" : "generation request failed" };
  }
}

// The statements that record one attempt, and the state it leaves.
function attemptWrites(db: D1Database, row: DueRow, found: Found, now: Date): { state: CheckState; writes: D1PreparedStatement[] } {
  const at = now.toISOString();
  const attempts = row.attempts + 1;
  if ("record" in found) {
    const r = found.record;
    const record = [r.promptTokens, r.completionTokens, r.cachedTokens, r.reasoningTokens, r.costUsd, r.streamed === undefined ? null : r.streamed ? 1 : 0, r.cancelled === undefined ? null : r.cancelled ? 1 : 0];
    const done = (state: CheckState, differences: Differences | undefined) =>
      db
        .prepare(
          `UPDATE model_call_checks SET state = ?, attempts = ?, next_at = NULL, checked_at = ?, last_error = NULL,
             prompt_tokens = ?, completion_tokens = ?, cached_tokens = ?, reasoning_tokens = ?, cost_usd = ?, streamed = ?, cancelled = ?, differences = ?
           WHERE call_id = ?`,
        )
        .bind(state, attempts, at, ...record, differences && Object.keys(differences).length ? JSON.stringify(differences) : null, row.call_id);
    if (row.usage_source === "none") {
      // The estimate it replaces, figure by figure.
      const replaced = compareWithRecord(figuresOf(row), r);
      const fill = db
        .prepare(
          `UPDATE model_calls SET input_tokens = ?, cached_input_tokens = ?, cache_write_tokens = 0, cache_write_1h_tokens = 0, output_tokens = ?,
             reasoning_tokens = ?, cost_usd = ?, cost_source = 'reported', usage_source = 'generation', costed_conservatively = NULL,
             output_unbounded = 0
           WHERE id = ? AND usage_source = 'none'`,
        )
        .bind(Math.max(0, r.promptTokens - r.cachedTokens), r.cachedTokens, r.completionTokens, r.reasoningTokens, r.costUsd, row.call_id);
      return { state: "filled", writes: [fill, done("filled", replaced)] };
    }
    const differences = compareWithRecord(figuresOf(row), r);
    if (r.costUsd - row.cost_usd > COST_ROUNDING_USD) {
      const correct = db
        .prepare("UPDATE model_calls SET cost_usd = ?, cost_source = 'reported', costed_conservatively = NULL WHERE id = ?")
        .bind(r.costUsd, row.call_id);
      return { state: "corrected", writes: [correct, done("corrected", differences)] };
    }
    const state: CheckState = Object.keys(differences).length ? "differs" : "agrees";
    return { state, writes: [done(state, differences)] };
  }
  const error = "error" in found ? found.error : null;
  const wait = RETRY_AFTER_MS[row.attempts];
  const state: CheckState = wait !== undefined ? "pending" : error ? "failed" : "missing";
  const next = wait !== undefined ? new Date(now.getTime() + wait).toISOString() : null;
  return {
    state,
    writes: [
      db.prepare("UPDATE model_call_checks SET state = ?, attempts = ?, next_at = ?, checked_at = ?, last_error = ? WHERE call_id = ?").bind(state, attempts, next, at, error, row.call_id),
    ],
  };
}

// One tick: the due checks, oldest first, at most `limit`. The plug-ins are
// built (which reads the stored model catalog) only when a check is due, and
// each user's key is opened once a tick. A check that fails to write is left
// due for the next tick.
export async function checkDueCalls(db: D1Database, readPlugins: () => Promise<PluginRegistry>, now: Date, limit = CHECKS_PER_TICK): Promise<CheckTick> {
  const { results } = await db
    .prepare(
      `SELECT c.call_id, c.user_id, c.attempts, m.provider, m.provider_call_id, m.input_tokens, m.cached_input_tokens, m.cache_write_tokens,
         m.cache_write_1h_tokens, m.output_tokens, m.reasoning_tokens, m.cost_usd, m.usage_source
       FROM model_call_checks c JOIN model_calls m ON m.id = c.call_id
       WHERE c.state = 'pending' AND c.next_at <= ? ORDER BY c.next_at, c.call_id LIMIT ?`,
    )
    .bind(now.toISOString(), limit)
    .all<DueRow>();
  const tick: CheckTick = { checked: 0, states: {} };
  if (!results.length) return tick;
  const plugins = await readPlugins();
  const credentials = new Map<string, Promise<unknown>>();
  for (const row of results) {
    const found = await readRecord(db, plugins, row, credentials);
    const { state, writes } = attemptWrites(db, row, found, now);
    await db.batch(writes);
    tick.checked++;
    tick.states[state] = (tick.states[state] ?? 0) + 1;
  }
  return tick;
}

// Models › Usage's check card, for the user's OpenRouter calls this month.
export interface MonthChecks {
  // Calls by their check: each state, `unchecked` for a call with
  // OpenRouter's ID but no check (made before checks began), and `no_id` for
  // a call OpenRouter gave no ID (refused before it began), which has no
  // record to check.
  calls: Partial<Record<CheckState | "unchecked" | "no_id", number>>;
  // Calls whose reply carried no usage, still at list price: an upper bound,
  // but for the `unbounded` ones among them, whose output could not be
  // bounded, so their cost is an estimate that may be below OpenRouter's.
  estimated: { calls: number; usd: number; unbounded: number };
  // The newest calls that need a look: their figures differ (and the cost
  // was corrected to OpenRouter's), OpenRouter has no record, the app could
  // not ask, or they are still estimated.
  attention: AttentionCall[];
}

export interface AttentionCall {
  at: string;
  task: string;
  model: string;
  callId: string | null;
  costUsd: number;
  state: CheckState | "unchecked" | "no_id";
  estimated: boolean;
  // Estimated, with its output not bounded.
  unbounded: boolean;
  differences?: Differences;
  lastError?: string;
}

export const ATTENTION_ROWS = 20;

const parseDifferences = (text: string | null): Differences | undefined => {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as Differences;
  } catch {
    return undefined;
  }
};

export async function readMonthChecks(db: D1Database, userId: string, now: Date): Promise<MonthChecks> {
  const since = monthStart(now).toISOString();
  const state = `coalesce(c.state, CASE WHEN m.provider_call_id IS NULL THEN 'no_id' ELSE 'unchecked' END)`;
  const [counts, attention] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT ${state} AS state, count(*) AS calls,
           sum(CASE WHEN m.usage_source = 'none' THEN 1 ELSE 0 END) AS estimatedCalls,
           sum(CASE WHEN m.usage_source = 'none' THEN m.cost_usd ELSE 0 END) AS estimatedUsd,
           sum(CASE WHEN m.usage_source = 'none' AND m.output_unbounded = 1 THEN 1 ELSE 0 END) AS unboundedCalls
         FROM model_calls m LEFT JOIN model_call_checks c ON c.call_id = m.id
         WHERE m.user_id = ?1 AND m.provider = 'openrouter' AND m.at >= ?2 GROUP BY 1`,
      )
      .bind(userId, since),
    db
      .prepare(
        `SELECT m.at, m.task, m.model, m.provider_call_id AS callId, m.cost_usd AS costUsd, ${state} AS state,
           m.usage_source = 'none' AS estimated, m.usage_source = 'none' AND m.output_unbounded = 1 AS unbounded, c.differences, c.last_error AS lastError
         FROM model_calls m LEFT JOIN model_call_checks c ON c.call_id = m.id
         WHERE m.user_id = ?1 AND m.provider = 'openrouter' AND m.at >= ?2
           AND (c.state IN ('differs', 'corrected', 'missing', 'failed') OR m.usage_source = 'none')
         ORDER BY m.id DESC LIMIT ?3`,
      )
      .bind(userId, since, ATTENTION_ROWS),
  ]);
  const out: MonthChecks = { calls: {}, estimated: { calls: 0, usd: 0, unbounded: 0 }, attention: [] };
  for (const r of counts!.results) {
    out.calls[r.state as keyof MonthChecks["calls"]] = Number(r.calls);
    out.estimated.calls += Number(r.estimatedCalls ?? 0);
    out.estimated.usd += Number(r.estimatedUsd ?? 0);
    out.estimated.unbounded += Number(r.unboundedCalls ?? 0);
  }
  out.attention = attention!.results.map((r) => {
    const differences = parseDifferences(r.differences as string | null);
    return {
      at: String(r.at),
      task: String(r.task),
      model: String(r.model),
      callId: (r.callId as string | null) ?? null,
      costUsd: Number(r.costUsd),
      state: r.state as AttentionCall["state"],
      estimated: Boolean(r.estimated),
      unbounded: Boolean(r.unbounded),
      ...(differences ? { differences } : {}),
      ...(r.lastError ? { lastError: String(r.lastError) } : {}),
    };
  });
  return out;
}

// The app's count of the user's OpenRouter calls since a time (when the
// current key was made), for the credit OpenRouter drew for that key over
// the same period: the cost, how much of it is still an estimate, and how
// many of those calls wait for their check.
export interface KeySpend {
  calls: number;
  costUsd: number;
  estimatedUsd: number;
  // Of the estimated calls, those whose output could not be bounded.
  unbounded: number;
  pending: number;
}

export async function readKeySpend(db: D1Database, userId: string, since: Date): Promise<KeySpend> {
  const row = await db
    .prepare(
      `SELECT count(*) AS calls, coalesce(sum(m.cost_usd), 0) AS costUsd,
         coalesce(sum(CASE WHEN m.usage_source = 'none' THEN m.cost_usd ELSE 0 END), 0) AS estimatedUsd,
         coalesce(sum(CASE WHEN m.usage_source = 'none' AND m.output_unbounded = 1 THEN 1 ELSE 0 END), 0) AS unbounded,
         coalesce(sum(CASE WHEN c.state = 'pending' THEN 1 ELSE 0 END), 0) AS pending
       FROM model_calls m LEFT JOIN model_call_checks c ON c.call_id = m.id
       WHERE m.user_id = ? AND m.provider = 'openrouter' AND m.at >= ?`,
    )
    .bind(userId, since.toISOString())
    .first<KeySpend>();
  return { calls: row?.calls ?? 0, costUsd: row?.costUsd ?? 0, estimatedUsd: row?.estimatedUsd ?? 0, unbounded: row?.unbounded ?? 0, pending: row?.pending ?? 0 };
}

// One call of a run, as Admin · Usage check shows it: the ledger row's
// figures and OpenRouter's record of the call, where it has been read.
export interface RunCall {
  id: number;
  at: string;
  model: string;
  status: number;
  streamed: boolean;
  usageSource: "reply" | "generation" | "none" | null;
  // Estimated (`usageSource` 'none') with its output not bounded.
  outputUnbounded: boolean;
  callId: string | null;
  row: RowFigures;
  costSource: string | null;
  check?: { state: CheckState; attempts: number; record?: CallRecord; differences?: Differences; lastError?: string };
}

export async function readRunCalls(db: D1Database, userId: string, runId: string): Promise<RunCall[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.at, m.model, m.status, m.streamed, m.usage_source, m.output_unbounded, m.provider_call_id, m.input_tokens, m.cached_input_tokens,
         m.cache_write_tokens, m.cache_write_1h_tokens, m.output_tokens, m.reasoning_tokens, m.cost_usd, m.cost_source,
         c.state, c.attempts, c.prompt_tokens, c.completion_tokens, c.cached_tokens, c.reasoning_tokens AS c_reasoning, c.cost_usd AS c_cost,
         c.streamed AS c_streamed, c.cancelled, c.differences, c.last_error
       FROM model_calls m LEFT JOIN model_call_checks c ON c.call_id = m.id
       WHERE m.user_id = ? AND m.run_id = ? ORDER BY m.id`,
    )
    .bind(userId, runId)
    .all<Record<string, unknown>>();
  return results.map((r) => {
    const read = r.c_cost !== null && r.c_cost !== undefined;
    const differences = parseDifferences(r.differences as string | null);
    return {
      id: Number(r.id),
      at: String(r.at),
      model: String(r.model),
      status: Number(r.status),
      streamed: r.streamed === 1,
      usageSource: (r.usage_source as RunCall["usageSource"]) ?? null,
      outputUnbounded: r.usage_source === "none" && r.output_unbounded === 1,
      callId: (r.provider_call_id as string | null) ?? null,
      row: {
        inputTokens: Number(r.input_tokens),
        cachedInputTokens: Number(r.cached_input_tokens),
        cacheWriteTokens: Number(r.cache_write_tokens),
        cacheWrite1hTokens: Number(r.cache_write_1h_tokens),
        outputTokens: Number(r.output_tokens),
        reasoningTokens: Number(r.reasoning_tokens),
        costUsd: Number(r.cost_usd),
      },
      costSource: (r.cost_source as string | null) ?? null,
      ...(r.state
        ? {
            check: {
              state: r.state as CheckState,
              attempts: Number(r.attempts),
              ...(read
                ? {
                    record: {
                      promptTokens: Number(r.prompt_tokens),
                      completionTokens: Number(r.completion_tokens),
                      cachedTokens: Number(r.cached_tokens),
                      reasoningTokens: Number(r.c_reasoning),
                      costUsd: Number(r.c_cost),
                      ...(r.c_streamed !== null ? { streamed: r.c_streamed === 1 } : {}),
                      ...(r.cancelled !== null ? { cancelled: r.cancelled === 1 } : {}),
                    },
                  }
                : {}),
              ...(differences ? { differences } : {}),
              ...(r.last_error ? { lastError: String(r.last_error) } : {}),
            },
          }
        : {}),
    };
  });
}
