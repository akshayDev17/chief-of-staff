// The usage ledger (design-v3 1.7, Record A): one D1 row for every call the
// proxy sends to a provider, tagged with the user. Never a prompt or a reply.

import type { TokenKind } from "../prices/types";

export interface LedgerRow {
  userId: string;
  at: Date;
  task: string;
  site: string;
  company?: string;
  runId?: string;
  provider: string;
  model: string;
  region: string;
  tier?: string;
  pluginVersion: string;
  status: number;
  fallbackReason?: "refused" | "budget_spent";
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  // Of the output, the reasoning tokens.
  reasoningTokens: number;
  longPrompt: boolean;
  durationMs: number;
  costUsd: number;
  // How the cost was worked out: the provider's reported cost, or list prices.
  costSource: "reported" | "list_price";
  // Where the tokens and cost came from (migration 0020): the reply's own
  // usage, or none, when the reply carried none (an upper bound at list
  // price, until the provider's record of the call replaces it).
  usageSource: "reply" | "none";
  // A 'none' row whose output the plug-in could not bound (plugin.ts
  // Unread): an estimate, flagged as not bounded.
  outputUnbounded: boolean;
  streamed: boolean;
  // The provider's own ID for the call (OpenRouter's generation ID).
  providerCallId?: string;
  // Each kind costed above its own list price, which the table lacks, and
  // the rate used (proxy.ts costOf); empty when every kind had its own row.
  costedConservatively: Partial<Record<TokenKind, number>>;
}

// How long after a call ends its check against the provider's own record is
// first tried (src/proxy/checks.ts): OpenRouter's pages do not say how soon a
// generation's record is written.
export const FIRST_CHECK_AFTER_MS = 30_000;

// A streamed call's row is written when its stream begins, its check first
// due this long after: long past any stream, so the check never fills a row
// whose stream is still open, and still tried for a stream that never ends
// (the Worker stopped mid-stream). Its end moves the check to
// FIRST_CHECK_AFTER_MS after the end (updateStreamedRow).
export const OPEN_STREAM_CHECK_AFTER_MS = 3_600_000;

// The call's row and, when it has the provider's ID for the call, its
// pending check (model_call_checks), first due at `firstCheckAt`, in one
// batch. Returns the row's id.
export async function writeLedgerRow(db: D1Database, r: LedgerRow, firstCheckAt = new Date(r.at.getTime() + r.durationMs + FIRST_CHECK_AFTER_MS)): Promise<number> {
  const insert = db
    .prepare(
      `INSERT INTO model_calls (user_id, at, task, site, company, run_id, provider, model, region, tier, plugin_version, status,
         fallback, fallback_reason, input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens,
         long_prompt, duration_ms, cost_usd, costed_conservatively, cost_source, provider_call_id, reasoning_tokens, streamed, usage_source,
         output_unbounded)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29)`,
    )
    .bind(
      r.userId, r.at.toISOString(), r.task, r.site, r.company ?? null, r.runId ?? null, r.provider, r.model, r.region,
      r.tier ?? null, r.pluginVersion, r.status, r.fallbackReason ? 1 : 0, r.fallbackReason ?? null, r.inputTokens,
      r.cachedInputTokens, r.cacheWriteTokens, r.cacheWrite1hTokens, r.outputTokens, r.longPrompt ? 1 : 0, r.durationMs,
      r.costUsd, costedConservativelyText(r), r.costSource,
      r.providerCallId ?? null, r.reasoningTokens, r.streamed ? 1 : 0, r.usageSource,
      r.outputUnbounded ? 1 : 0,
    );
  if (!r.providerCallId) return (await insert.run()).meta.last_row_id;
  const [inserted] = await db.batch([
    insert,
    db.prepare("INSERT INTO model_call_checks (call_id, user_id, state, next_at) VALUES (last_insert_rowid(), ?, 'pending', ?)").bind(r.userId, firstCheckAt.toISOString()),
  ]);
  return inserted!.meta.last_row_id;
}

// A streamed call's row, written when its stream began, once the stream has
// ended: in place, never a second row. It takes what the end gave (the last
// chunk's usage, or the bound on what the stream carried) and the provider's
// ID where only the stream carried it; the call's check, written now if the
// row had none, is first due FIRST_CHECK_AFTER_MS after the end. A row the
// check has already filled from the provider's record is left as it is.
export async function updateStreamedRow(db: D1Database, id: number, r: LedgerRow): Promise<void> {
  const update = db
    .prepare(
      `UPDATE model_calls SET status = ?, input_tokens = ?, cached_input_tokens = ?, cache_write_tokens = ?, cache_write_1h_tokens = ?,
         output_tokens = ?, reasoning_tokens = ?, long_prompt = ?, duration_ms = ?, cost_usd = ?, costed_conservatively = ?, cost_source = ?,
         usage_source = ?, output_unbounded = ?, provider_call_id = coalesce(provider_call_id, ?)
       WHERE id = ? AND usage_source = 'none'`,
    )
    .bind(
      r.status, r.inputTokens, r.cachedInputTokens, r.cacheWriteTokens, r.cacheWrite1hTokens, r.outputTokens, r.reasoningTokens,
      r.longPrompt ? 1 : 0, r.durationMs, r.costUsd, costedConservativelyText(r), r.costSource, r.usageSource, r.outputUnbounded ? 1 : 0,
      r.providerCallId ?? null, id,
    );
  if (!r.providerCallId) {
    await update.run();
    return;
  }
  const firstCheck = new Date(r.at.getTime() + r.durationMs + FIRST_CHECK_AFTER_MS).toISOString();
  await db.batch([
    update,
    db
      .prepare(
        `INSERT INTO model_call_checks (call_id, user_id, state, next_at) VALUES (?1, ?2, 'pending', ?3)
         ON CONFLICT (call_id) DO UPDATE SET next_at = excluded.next_at WHERE model_call_checks.state = 'pending'`,
      )
      .bind(id, r.userId, firstCheck),
  ]);
}

const costedConservativelyText = (r: LedgerRow): string | null => (Object.keys(r.costedConservatively).length ? JSON.stringify(r.costedConservatively) : null);

// Months run in UTC: spend counts from 00:00 UTC on the 1st.
export const monthStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
export const nextMonthStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

// The user's spend at one provider since the 1st, as each call was costed
// (the provider's reported cost, or list prices).
export async function monthSpend(db: D1Database, userId: string, provider: string, now: Date): Promise<number> {
  const row = await db
    .prepare("SELECT coalesce(sum(cost_usd), 0) AS spent FROM model_calls WHERE user_id = ? AND provider = ? AND at >= ?")
    .bind(userId, provider, monthStart(now).toISOString())
    .first<{ spent: number }>();
  return row?.spent ?? 0;
}
