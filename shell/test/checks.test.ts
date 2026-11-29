// Each call checked against the provider's own record of it (T118,
// src/proxy/checks.ts): the pending check written with the row, its tries
// on the every-minute tick, and what each finding leaves in the ledger and
// on Models › Usage. The records are the test plug-in's, in the shape the
// OpenRouter plug-in reads from OpenRouter's documented generation record
// (test/openrouter.test.ts).
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { setBudget } from "../src/proxy/budgets";
import { compareWithRecord, checkDueCalls, COST_ROUNDING_USD, readKeySpend, readMonthChecks, RETRY_AFTER_MS } from "../src/proxy/checks";
import { deleteConnection, writeConnection } from "../src/proxy/connections";
import { FIRST_CHECK_AFTER_MS, monthSpend, OPEN_STREAM_CHECK_AFTER_MS } from "../src/proxy/ledger";
import { ProviderRefusal, type CallRecord, type StreamEnd } from "../src/proxy/plugin";
import { boundCost, callModel, modelPrices, type ModelCall } from "../src/proxy/proxy";
import { ok, seedPrices, testPlugin, userFor, type TestPlugin } from "./test-plugin";

const NOW = new Date("2026-11-27T10:00:00Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);

let openrouter: TestPlugin;
let userId: string;

const sonnet = { provider: "openrouter", model: "test-sonnet", location: "global", request: { prompt: "a prompt" } } as const;
const call = (over: Partial<ModelCall> = {}): ModelCall => ({ userId, task: "fill", runId: "run-1", main: sonnet, ...over });
const plugins = async () => ({ openrouter });
const tick = (when: Date) => checkDueCalls(env.DB, plugins, when);

const checkRow = async () =>
  (await env.DB.prepare("SELECT c.*, m.provider_call_id FROM model_call_checks c JOIN model_calls m ON m.id = c.call_id ORDER BY c.call_id").all<Record<string, unknown>>()).results;
const callRow = async () => (await env.DB.prepare("SELECT * FROM model_calls ORDER BY id").all<Record<string, unknown>>()).results;

// What the test reply below reports: 2,000 uncached, 5,000 cached and 500
// written of 7,500 input tokens, and 400 output, 120 of them reasoning.
const REPLY = { input: 2000, cachedInput: 5000, cacheWrite1h: 500, output: 400, reasoning: 120, reportedCostUsd: 0.0123 };
const AGREEING: CallRecord = { promptTokens: 7500, completionTokens: 400, cachedTokens: 5000, reasoningTokens: 120, costUsd: 0.0123, streamed: false, cancelled: false };

beforeEach(async () => {
  await seedPrices();
  openrouter = testPlugin();
  userId = (await userFor("owner-sub")).id;
  await writeConnection(env.DB, userId, openrouter, { method: "oauth_pkce", key_hash: "a".repeat(64) }, NOW);
  await setBudget(env.DB, userId, "openrouter", 30, "accepted", NOW);
});

// The database as the check sees it, every statement it prepares counted.
const countingDb = (sql: string[], batches: number[]): D1Database =>
  new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") return (query: string) => (sql.push(query.trim().split(/\s+/)[0]!.toUpperCase()), target.prepare(query));
      if (key === "batch") return (statements: D1PreparedStatement[]) => (batches.push(statements.length), target.batch(statements));
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

describe("an idle tick, with no check due", () => {
  it("rides the every-minute trigger: one indexed read, no write, no plug-ins built and no OpenRouter request", async () => {
    // One call checked already, one not yet due.
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" }, { ...ok(REPLY), callId: "gen-2" });
    openrouter.records["gen-1"] = AGREEING;
    await callModel(env.DB, { openrouter }, call(), () => at(-120_000));
    await tick(at(0));
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    const sql: string[] = [];
    const batches: number[] = [];
    let built = 0;
    const reads = openrouter.recordReads.length;
    expect(await checkDueCalls(countingDb(sql, batches), async () => (built++, { openrouter }), at(1_000))).toEqual({ checked: 0, states: {} });
    expect(sql).toEqual(["SELECT"]);
    expect(batches).toEqual([]);
    expect(built).toBe(0);
    expect(openrouter.recordReads).toHaveLength(reads);
    // The read finds due checks through their index, not by scanning the ledger.
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT c.call_id FROM model_call_checks c JOIN model_calls m ON m.id = c.call_id
       WHERE c.state = 'pending' AND c.next_at <= ? ORDER BY c.next_at, c.call_id LIMIT ?`,
    ).bind(NOW.toISOString(), 25).all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" | ")).toMatch(/model_call_checks_due/);
  });

  it("asks OpenRouter once for each due call, opening each user's key once a tick", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" }, { ...ok(REPLY), callId: "gen-2" }, { ...ok(REPLY), callId: "gen-3" });
    for (const id of ["gen-1", "gen-2", "gen-3"]) openrouter.records[id] = AGREEING;
    for (let i = 0; i < 3; i++) await callModel(env.DB, { openrouter }, call(), () => NOW);
    const minted = openrouter.minted.length;
    expect((await tick(at(60_000))).states).toEqual({ agrees: 3 });
    // Compared as a set: each check is due at the call's start plus its real
    // wall-clock duration plus 30s, so a call that took a millisecond longer is
    // due later and read later; the order is oldest-due first, not insertion.
    expect(openrouter.recordReads.map((r) => r.callId).sort()).toEqual(["gen-1", "gen-2", "gen-3"]);
    expect(openrouter.minted).toHaveLength(minted + 1);
  });
});

describe("a call's check against the provider's own record", () => {
  it("is written pending with the row, and first tried once the call is 30 seconds old", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" });
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    const [check] = await checkRow();
    expect(check).toMatchObject({ state: "pending", attempts: 0, provider_call_id: "gen-1", user_id: userId });
    const due = new Date(check!.next_at as string);
    expect(due.getTime() - NOW.getTime()).toBeGreaterThanOrEqual(FIRST_CHECK_AFTER_MS);
    expect(due.getTime() - NOW.getTime()).toBeLessThan(FIRST_CHECK_AFTER_MS + 5_000);
    expect(await tick(at(1_000))).toEqual({ checked: 0, states: {} });
    expect(openrouter.recordReads).toEqual([]);
  });

  it("agrees when every figure equals the row's, read with the user's own credential", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" });
    openrouter.records["gen-1"] = AGREEING;
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    expect(await tick(at(60_000))).toEqual({ checked: 1, states: { agrees: 1 } });
    expect(openrouter.recordReads).toEqual([{ credential: openrouter.minted.at(-1), callId: "gen-1" }]);
    expect(await checkRow()).toEqual([
      expect.objectContaining({ state: "agrees", attempts: 1, next_at: null, prompt_tokens: 7500, completion_tokens: 400, cached_tokens: 5000, reasoning_tokens: 120, cost_usd: 0.0123, streamed: 0, cancelled: 0, differences: null }),
    ]);
    // Done: never tried again.
    expect(await tick(at(3_600_000))).toEqual({ checked: 0, states: {} });
  });

  it("differs on any figure, keeping both sides, and within OpenRouter's rounding a cost still agrees", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" });
    openrouter.records["gen-1"] = { ...AGREEING, promptTokens: 7400, costUsd: 0.0115 };
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    expect((await tick(at(60_000))).states).toEqual({ differs: 1 });
    const [check] = await checkRow();
    expect(JSON.parse(check!.differences as string)).toEqual({ prompt_tokens: [7500, 7400], cost_usd: [0.0123, 0.0115] });
    // OpenRouter's cost below the row's leaves the row as it was.
    expect(await callRow()).toEqual([expect.objectContaining({ cost_usd: 0.0123, cost_source: "reported" })]);
    const month = await readMonthChecks(env.DB, userId, at(60_000));
    expect(month.calls).toEqual({ differs: 1 });
    expect(month.attention).toEqual([expect.objectContaining({ task: "fill", model: "test-sonnet", callId: "gen-1", state: "differs", differences: { prompt_tokens: [7500, 7400], cost_usd: [0.0123, 0.0115] } })]);
    const row = { inputTokens: 2000, cachedInputTokens: 5000, cacheWriteTokens: 0, cacheWrite1hTokens: 500, outputTokens: 400, reasoningTokens: 120, costUsd: 0.0123 };
    expect(compareWithRecord(row, { ...AGREEING, costUsd: 0.0123 + COST_ROUNDING_USD * 0.9 })).toEqual({});
    expect(compareWithRecord(row, { ...AGREEING, costUsd: 0.0123 + COST_ROUNDING_USD * 1.1 })).toHaveProperty("cost_usd");
  });

  it("takes OpenRouter's cost when it billed more than the row holds, so the budget follows the bill, and shows the row as corrected", async () => {
    openrouter.replies.push({ ...ok({ ...REPLY, reportedCostUsd: undefined }), callId: "gen-1" });
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    const [listed] = await callRow();
    expect(listed).toMatchObject({ cost_source: "list_price" });
    const counted = listed!.cost_usd as number;
    openrouter.records["gen-1"] = { ...AGREEING, costUsd: counted + 0.001 };
    expect((await tick(at(60_000))).states).toEqual({ corrected: 1 });
    expect(await callRow()).toEqual([expect.objectContaining({ cost_usd: counted + 0.001, cost_source: "reported", costed_conservatively: null, usage_source: "reply" })]);
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBe(counted + 0.001);
    const [check] = await checkRow();
    expect(check).toMatchObject({ state: "corrected", next_at: null, cost_usd: counted + 0.001 });
    expect(JSON.parse(check!.differences as string)).toEqual({ cost_usd: [counted, counted + 0.001] });
    const month = await readMonthChecks(env.DB, userId, at(60_000));
    expect(month.calls).toEqual({ corrected: 1 });
    expect(month.attention).toEqual([expect.objectContaining({ callId: "gen-1", state: "corrected", costUsd: counted + 0.001, differences: { cost_usd: [counted, counted + 0.001] } })]);
    expect(await tick(at(3_600_000))).toEqual({ checked: 0, states: {} });
  });

  it("tries again while the provider has no record yet, then ends missing after the last try", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" });
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    let when = at(FIRST_CHECK_AFTER_MS + 1_000);
    for (const wait of RETRY_AFTER_MS) {
      expect((await tick(when)).states).toEqual({ pending: 1 });
      const [check] = await checkRow();
      expect(new Date(check!.next_at as string).getTime()).toBe(when.getTime() + wait);
      expect(await tick(new Date(when.getTime() + wait - 1))).toEqual({ checked: 0, states: {} });
      when = new Date(when.getTime() + wait);
    }
    expect((await tick(when)).states).toEqual({ missing: 1 });
    expect(await checkRow()).toEqual([expect.objectContaining({ state: "missing", attempts: RETRY_AFTER_MS.length + 1, next_at: null })]);
    expect((await readMonthChecks(env.DB, userId, when)).attention).toEqual([expect.objectContaining({ state: "missing" })]);
  });

  const exhaust = async () => {
    let when = at(FIRST_CHECK_AFTER_MS + 1_000);
    for (const wait of [...RETRY_AFTER_MS, 0]) {
      await tick(when);
      when = new Date(when.getTime() + wait);
    }
  };

  it("ends failed when the provider refuses to give the record, naming the refusal but never its words", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" }, { ...ok(REPLY), callId: "gen-2" });
    openrouter.records["gen-1"] = new ProviderRefusal({ step: "generation", status: 403, errorName: "HTTP 403", message: "words that may quote the key" });
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    await exhaust();
    expect((await checkRow()).map((c) => [c.provider_call_id, c.state, c.last_error])).toEqual([
      ["gen-1", "failed", "generation 403 HTTP 403"],
      ["gen-2", "missing", null],
    ]);
  });

  it("ends failed when the record request times out or the network fails, naming a request failure, never no credential or the error's words", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" }, { ...ok(REPLY), callId: "gen-2" });
    openrouter.records["gen-1"] = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    openrouter.records["gen-2"] = new TypeError("fetch failed: words that may quote the key");
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    await exhaust();
    expect((await checkRow()).map((c) => [c.provider_call_id, c.state, c.last_error])).toEqual([
      ["gen-1", "failed", "generation request timed out"],
      ["gen-2", "failed", "generation request failed"],
    ]);
  });

  it("flags a row whose output could not be bounded, and clears the flag once the record fills it", async () => {
    const bound = { input: 30_000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 40, longPrompt: false };
    openrouter.replies.push({ status: 200, body: { reply: "cut short" }, unread: { why: "the stream was cut before its last chunk", bound, outputBounded: false }, callId: "gen-cut" });
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    expect(await callRow()).toEqual([expect.objectContaining({ usage_source: "none", output_unbounded: 1, output_tokens: 40 })]);
    expect((await readMonthChecks(env.DB, userId, NOW)).estimated).toMatchObject({ calls: 1, unbounded: 1 });
    expect((await readMonthChecks(env.DB, userId, NOW)).attention).toEqual([expect.objectContaining({ estimated: true, unbounded: true })]);
    expect(await readKeySpend(env.DB, userId, NOW)).toMatchObject({ unbounded: 1 });

    openrouter.records["gen-cut"] = { promptTokens: 7_000, completionTokens: 900, cachedTokens: 0, reasoningTokens: 0, costUsd: 0.04, streamed: true, cancelled: false };
    expect((await tick(at(60_000))).states).toEqual({ filled: 1 });
    expect(await callRow()).toEqual([expect.objectContaining({ usage_source: "generation", output_unbounded: 0, output_tokens: 900 })]);
    expect((await readMonthChecks(env.DB, userId, at(60_000))).estimated).toEqual({ calls: 0, usd: 0, unbounded: 0 });
  });

  it("ends failed when the user is no longer connected, with no credential minted", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" });
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    const minted = openrouter.minted.length;
    await deleteConnection(env.DB, userId, "openrouter");
    await exhaust();
    expect((await checkRow()).map((c) => [c.state, c.last_error])).toEqual([["failed", "not connected"]]);
    expect(openrouter.minted).toHaveLength(minted);
    expect(openrouter.recordReads).toEqual([]);
  });

  it("fills a row whose reply carried no usage with the provider's record, so the budget counts what was billed", async () => {
    const bound = { input: 30_000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1200, longPrompt: false };
    openrouter.replies.push({ status: 200, body: { reply: "cut short" }, unread: { why: "the stream was cut before its last chunk", bound, outputBounded: true }, callId: "gen-cut" });
    const outcome = await callModel(env.DB, { openrouter }, call(), () => NOW);
    const { short, long } = await modelPrices(env.DB, sonnet);
    const estimate = boundCost(bound, short, long).usd;
    // test-sonnet's dearest input-side rate is its long-prompt 5-minute
    // write, $7.50, and its dearer output rate the long prompt's $22.50.
    expect(estimate).toBeCloseTo((30_000 * 7.5 + 1200 * 22.5) / 1e6, 12);
    expect(outcome).toMatchObject({ kind: "answered", costUsd: estimate });
    expect(await callRow()).toEqual([expect.objectContaining({ usage_source: "none", cost_source: "list_price", cost_usd: estimate, input_tokens: 30_000, output_tokens: 1200 })]);
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBeCloseTo(estimate, 12);
    let month = await readMonthChecks(env.DB, userId, NOW);
    expect(month.estimated).toEqual({ calls: 1, usd: estimate, unbounded: 0 });
    expect(month.attention).toEqual([expect.objectContaining({ state: "pending", estimated: true, costUsd: estimate })]);

    openrouter.records["gen-cut"] = { promptTokens: 7_000, completionTokens: 35, cachedTokens: 0, reasoningTokens: 0, costUsd: 0.021_525, streamed: true, cancelled: true };
    expect((await tick(at(60_000))).states).toEqual({ filled: 1 });
    expect(await callRow()).toEqual([
      expect.objectContaining({ usage_source: "generation", cost_source: "reported", cost_usd: 0.021_525, input_tokens: 7_000, cached_input_tokens: 0, output_tokens: 35, costed_conservatively: null }),
    ]);
    const [check] = await checkRow();
    expect(check).toMatchObject({ state: "filled", cancelled: 1, streamed: 1 });
    expect(JSON.parse(check!.differences as string)).toMatchObject({ prompt_tokens: [30_000, 7_000], cost_usd: [estimate, 0.021_525] });
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBe(0.021_525);
    month = await readMonthChecks(env.DB, userId, at(60_000));
    expect(month).toEqual({ calls: { filled: 1 }, estimated: { calls: 0, usd: 0, unbounded: 0 }, attention: [] });
  });
});

describe("a streamed call's row", () => {
  const OPEN = { why: "the stream has not ended", bound: { input: 30_000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1200, longPrompt: false }, outputBounded: true };
  const RECORD: CallRecord = { promptTokens: 7_000, completionTokens: 35, cachedTokens: 0, reasoningTokens: 0, costUsd: 0.021_525, streamed: true, cancelled: true };

  it("stays at its bound, counted in the budget, when the Worker stops mid-stream, and is filled from the provider's record once past any stream", async () => {
    // The stream never ends: the isolate running it is gone.
    openrouter.replies.push({ status: 200, body: undefined, stream: new ReadableStream(), ended: new Promise(() => {}), unread: OPEN, callId: "gen-open" });
    openrouter.records["gen-open"] = RECORD;
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    const { short, long } = await modelPrices(env.DB, sonnet);
    const estimate = boundCost(OPEN.bound, short, long).usd;
    expect(await callRow()).toEqual([expect.objectContaining({ streamed: 1, usage_source: "none", cost_source: "list_price", cost_usd: estimate })]);
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBeCloseTo(estimate, 12);
    expect((await readMonthChecks(env.DB, userId, NOW)).attention).toEqual([expect.objectContaining({ state: "pending", estimated: true, callId: "gen-open" })]);
    // Never checked while its stream may still be open.
    expect(await tick(at(OPEN_STREAM_CHECK_AFTER_MS - 1_000))).toEqual({ checked: 0, states: {} });
    expect(openrouter.recordReads).toEqual([]);
    expect((await tick(at(OPEN_STREAM_CHECK_AFTER_MS))).states).toEqual({ filled: 1 });
    expect(await callRow()).toEqual([expect.objectContaining({ usage_source: "generation", cost_source: "reported", cost_usd: 0.021_525, input_tokens: 7_000, output_tokens: 35 })]);
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBe(0.021_525);
  });

  it("is one row, updated in place when its stream ends, and checked soon after the end", async () => {
    let end!: (e: StreamEnd) => void;
    openrouter.replies.push({ status: 200, body: undefined, stream: new ReadableStream(), ended: new Promise<StreamEnd>((resolve) => (end = resolve)), unread: OPEN, callId: "gen-1" });
    openrouter.records["gen-1"] = AGREEING;
    const outcome = await callModel(env.DB, { openrouter }, call(), () => NOW);
    end({ callId: "gen-1", usage: { cacheWrite: 0, longPrompt: false, ...REPLY } });
    await (outcome as Extract<typeof outcome, { kind: "streaming" }>).ledgered;
    expect(await callRow()).toEqual([expect.objectContaining({ streamed: 1, usage_source: "reply", cost_usd: 0.0123, input_tokens: 2000, output_tokens: 400 })]);
    expect((await tick(at(60_000))).states).toEqual({ agrees: 1 });
  });
});

describe("what Models › Usage reads", () => {
  it("counts calls made before checks began, and calls the provider gave no ID, apart", async () => {
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" }, { status: 429, body: { error: { code: 429 } }, error: { name: "HTTP 429", message: "Rate limited" } });
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    // A row from before this release: OpenRouter's ID, no check.
    await env.DB.prepare(
      `INSERT INTO model_calls (user_id, at, task, site, provider, model, region, plugin_version, status, fallback, duration_ms, cost_usd, cost_source, provider_call_id)
       VALUES (?, ?, 'fill', 'none', 'openrouter', 'test-sonnet', 'global', 'old', 200, 0, 1, 0.5, 'reported', 'gen-old')`,
    ).bind(userId, NOW.toISOString()).run();
    expect((await readMonthChecks(env.DB, userId, NOW)).calls).toEqual({ pending: 1, no_id: 1, unchecked: 1 });
  });

  it("sums the app's count since the current key was made, with what is still estimated or waiting", async () => {
    const bound = { input: 1000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 10, longPrompt: false };
    openrouter.replies.push({ ...ok(REPLY), callId: "gen-1" }, { status: 200, body: {}, unread: { why: "the reply carried no usage", bound, outputBounded: true }, callId: "gen-2" });
    await callModel(env.DB, { openrouter }, call(), () => at(-60_000));
    await callModel(env.DB, { openrouter }, call(), () => NOW);
    const spend = await readKeySpend(env.DB, userId, NOW);
    expect(spend).toMatchObject({ calls: 1, pending: 1 });
    expect(spend.estimatedUsd).toBeGreaterThan(0);
    expect(spend.costUsd).toBe(spend.estimatedUsd);
    expect((await readKeySpend(env.DB, userId, at(-120_000))).calls).toBe(2);
  });
});
