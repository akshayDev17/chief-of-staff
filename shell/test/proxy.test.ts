import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setBudget } from "../src/proxy/budgets";
import { writeConnection } from "../src/proxy/connections";
import { FIRST_CHECK_AFTER_MS, monthSpend, OPEN_STREAM_CHECK_AFTER_MS } from "../src/proxy/ledger";
import { recentAlerts } from "../src/prices/store";
import type { StreamEnd } from "../src/proxy/plugin";
import { callModel, costOf, unstreamed, type ModelCall } from "../src/proxy/proxy";
import { dumpEveryTable, ok, refused, seedPrices, testPlugin, userFor, type TestPlugin } from "./test-plugin";

const NOW = new Date("2026-11-27T10:00:00Z");
const clock = () => NOW;
const PROMPT = "PROMPT-BODY-never-stored";

let openrouter: TestPlugin;
let userId: string;

const ledger = async (user = userId) =>
  (await env.DB.prepare("SELECT * FROM model_calls WHERE user_id = ? ORDER BY id").bind(user).all<Record<string, unknown>>()).results;

const sonnet = { provider: "openrouter", model: "test-sonnet", location: "global", request: { prompt: PROMPT } } as const;
const mini = { provider: "openrouter", model: "test-mini", location: "global", request: { prompt: PROMPT } } as const;

const call = (over: Partial<ModelCall> = {}): ModelCall => ({ userId, task: "fill", site: "jobs.example.com", runId: "run-1", main: sonnet, fallback: mini, ...over });
const plugins = () => ({ openrouter });

beforeEach(async () => {
  await seedPrices();
  openrouter = testPlugin();
  userId = (await userFor("owner-sub")).id;
  await writeConnection(env.DB, userId, openrouter, { method: "oauth_pkce", key_hash: "a".repeat(64) }, NOW);
  await setBudget(env.DB, userId, "openrouter", 30, "accepted", NOW);
});

afterEach(() => vi.restoreAllMocks());

describe("one ledger row per call", () => {
  it("takes the cost OpenRouter reported, and keeps its generation ID", async () => {
    openrouter.replies.push({ ...ok({ input: 2000, cachedInput: 5000, cacheWrite1h: 500, output: 400, reportedCostUsd: 0.0123 }), callId: "gen-abc" });
    const outcome = await callModel(env.DB, plugins(), call(), clock);
    expect(outcome).toMatchObject({ kind: "answered", provider: "openrouter", fallback: false, status: 200, costUsd: 0.0123 });
    const rows = await ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: userId, at: NOW.toISOString(), task: "fill", site: "jobs.example.com", run_id: "run-1",
      provider: "openrouter", model: "test-sonnet", region: "global", tier: "Strongest", plugin_version: "test-openrouter-1",
      status: 200, fallback: 0, fallback_reason: null, input_tokens: 2000, cached_input_tokens: 5000,
      cache_write_tokens: 0, cache_write_1h_tokens: 500, output_tokens: 400, long_prompt: 0, costed_conservatively: null,
      cost_usd: 0.0123, cost_source: "reported", provider_call_id: "gen-abc",
    });
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBe(0.0123);
  });

  it("prices a reply that reports no cost from the table, at its own rows", async () => {
    openrouter.replies.push(ok({ input: 2000, cachedInput: 5000, cacheWrite: 1000, cacheWrite1h: 500, output: 400 }));
    await callModel(env.DB, plugins(), call(), clock);
    const [row] = await ledger();
    expect(row).toMatchObject({ cost_source: "list_price", provider_call_id: null });
    expect(row!.cost_usd).toBeCloseTo((2000 * 3 + 5000 * 0.3 + 1000 * 3.75 + 500 * 6 + 400 * 15) / 1e6, 12);
    expect(await recentAlerts(env.DB)).toEqual([]);
  });

  it("prices a long prompt at the long-prompt rows when no cost is reported", async () => {
    openrouter.replies.push(ok({ input: 250_000, cachedInput: 10_000, cacheWrite: 2000, output: 1000, longPrompt: true }));
    await callModel(env.DB, plugins(), call(), clock);
    const [row] = await ledger();
    expect(row).toMatchObject({ input_tokens: 250_000, long_prompt: 1 });
    expect(row!.cost_usd).toBeCloseTo((250_000 * 6 + 10_000 * 0.6 + 2000 * 7.5 + 1000 * 22.5) / 1e6, 12);
  });

  it("costs a kind with no row of its own never below the provider: cached input at input, else the dearest listed rate", () => {
    const at = (usdPerMTok: number) => ({ usdPerMTok, source: "openrouter-models", dateRead: "", stale: false }) as const;
    const short = { input: at(1), cache_write: at(1.25), output: at(4) };
    const long = { input: at(2), output: at(6) };
    const usage = { input: 1e6, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1e6, longPrompt: false };
    expect(costOf(usage, short, long)).toEqual({ usd: 5, source: "list_price", conservative: {} });
    expect(costOf({ ...usage, cachedInput: 1e6 }, short, long)).toEqual({ usd: 6, source: "list_price", conservative: { cached_input: 1 } });
    expect(costOf({ ...usage, cacheWrite1h: 1e6 }, short, long)).toEqual({ usd: 11, source: "list_price", conservative: { cache_write_1h: 6 } });
    expect(costOf({ ...usage, reportedCostUsd: 0.5 }, short, long)).toEqual({ usd: 0.5, source: "reported", conservative: {} });
  });

  it("adds the fee per call to a call that used tokens, and never prices a missing kind at it", () => {
    const at = (usdPerMTok: number) => ({ usdPerMTok, source: "openrouter-models", dateRead: "", stale: false }) as const;
    const short = { input: at(1), output: at(4), request: at(20_000) };
    const usage = { input: 1e6, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1e6, longPrompt: false };
    expect(costOf(usage, short, {}).usd).toBeCloseTo(5.02, 12);
    expect(costOf({ ...usage, cacheWrite1h: 1e6 }, short, {})).toMatchObject({ conservative: { cache_write_1h: 4 } });
    expect(costOf({ ...usage, input: 0, output: 0 }, short, {}).usd).toBe(0);
  });

  it("alerts the maintainers once a UTC day for a kind priced conservatively", async () => {
    const miniCall = call({ main: mini, fallback: undefined });
    for (let i = 0; i < 3; i++) {
      openrouter.replies.push(ok({ input: 800, cachedInput: 300, output: 50 }));
      await callModel(env.DB, plugins(), miniCall, clock);
    }
    const alerts = await recentAlerts(env.DB);
    expect(alerts).toEqual([expect.objectContaining({ kind: "price_missing", detail: expect.stringContaining("test-mini at OpenRouter (global) has no list price for cached_input") })]);
    const [row] = await ledger();
    expect(JSON.parse(row!.costed_conservatively as string)).toEqual({ cached_input: 0.25 });
  });

  it("sends the request untouched with a freshly minted credential", async () => {
    await callModel(env.DB, plugins(), call(), clock);
    expect(openrouter.calls[0]).toMatchObject({ model: "test-sonnet", location: "global", request: { prompt: PROMPT } });
    expect(openrouter.calls[0]!.credential).toBe(openrouter.minted[0]);
  });
});

describe("refusals before any provider is called", () => {
  it("refuses a model with no price, one the plug-in cannot call, and writes no row", async () => {
    expect(await callModel(env.DB, plugins(), call({ main: { ...sonnet, model: "unpriced" }, fallback: undefined }), clock)).toMatchObject({ kind: "refused", reason: "no_price" });
    const cannot = testPlugin("openrouter", { cannotCall: ["test-sonnet"] });
    expect(await callModel(env.DB, { openrouter: cannot }, call({ fallback: undefined }), clock)).toMatchObject({ kind: "refused", reason: "not_callable" });
    expect(await ledger()).toEqual([]);
  });

  it("refuses a provider whose monthly budget is not set, and a user not connected", async () => {
    await env.DB.prepare("DELETE FROM provider_budgets").run();
    expect(await callModel(env.DB, plugins(), call(), clock)).toMatchObject({ kind: "refused", reason: "no_budget", fallback: false });
    const other = (await userFor("friend-sub")).id;
    await setBudget(env.DB, other, "openrouter", 5, "typed", NOW);
    expect(await callModel(env.DB, plugins(), call({ userId: other }), clock)).toMatchObject({ kind: "refused", reason: "not_connected" });
  });

  it("refuses a fallback that is the main model itself", async () => {
    await expect(callModel(env.DB, plugins(), call({ fallback: sonnet }), clock)).rejects.toThrow(/another model/);
  });
});

describe("the monthly budget", () => {
  it("stops calls once the month's spend reaches it, until the 1st, and the fallback with them", async () => {
    await setBudget(env.DB, userId, "openrouter", 0.01, "typed", NOW);
    openrouter.replies.push(ok({ input: 1000, output: 100, reportedCostUsd: 0.02 }));
    await callModel(env.DB, plugins(), call(), clock);
    // The fallback shares the provider's budget, so it is not tried.
    expect(await callModel(env.DB, plugins(), call(), clock)).toMatchObject({ kind: "refused", reason: "budget_spent", resumesOn: "1 December", fallback: false });
    expect(openrouter.calls).toHaveLength(1);
    expect(await callModel(env.DB, plugins(), call(), () => new Date("2026-12-01T00:00:00Z"))).toMatchObject({ kind: "answered" });
  });

  it("is each user's own: another user's spend does not count", async () => {
    const other = (await userFor("friend-sub")).id;
    await env.DB.prepare("INSERT INTO model_calls (user_id, at, task, provider, model, region, plugin_version, status, fallback, duration_ms, cost_usd) VALUES (?, ?, 'fill', 'openrouter', 'test-sonnet', 'global', 'x', 200, 0, 1, 1000)")
      .bind(other, NOW.toISOString())
      .run();
    expect(await callModel(env.DB, plugins(), call(), clock)).toMatchObject({ kind: "answered" });
  });
});

describe("one fallback: another model on the same provider", () => {
  it("answers a 429 with the fallback model, both calls in the ledger and the fallback named", async () => {
    openrouter.replies.push(refused(429), ok({ input: 10, output: 1, reportedCostUsd: 0.000001 }));
    const outcome = await callModel(env.DB, plugins(), call(), clock);
    expect(outcome).toMatchObject({ kind: "answered", model: "test-mini", fallback: true });
    expect((await ledger()).map((r) => [r.model, r.status, r.fallback, r.fallback_reason])).toEqual([
      ["test-sonnet", 429, 0, null],
      ["test-mini", 200, 1, "refused"],
    ]);
  });

  it("answers a 5xx and no reply at all with the fallback", async () => {
    openrouter.replies.push(refused(502), ok({ input: 1, output: 1 }));
    expect(await callModel(env.DB, plugins(), call(), clock)).toMatchObject({ kind: "answered", fallback: true });
    openrouter.replies.push(new Error("network"), ok({ input: 1, output: 1 }));
    expect(await callModel(env.DB, plugins(), call(), clock)).toMatchObject({ kind: "answered", fallback: true });
  });

  it("answers any refusal of the main call with the fallback, and names the main model's own outcome", async () => {
    for (const status of [400, 402, 403, 404]) {
      openrouter.replies.push(refused(status), ok({ input: 1, output: 1 }));
      const outcome = await callModel(env.DB, plugins(), call(), clock);
      expect(outcome, String(status)).toMatchObject({ kind: "answered", model: "test-mini", fallback: true, fellBackFrom: { kind: "provider_error", model: "test-sonnet", status } });
    }
  });

  it("passes a key removed on OpenRouter and a missing key back without falling back: the fallback shares the key", async () => {
    openrouter.replies.push(refused(401));
    expect(await callModel(env.DB, plugins(), call(), clock)).toMatchObject({ kind: "provider_error", status: 401, fallback: false });
    expect(openrouter.calls).toHaveLength(1);
    const noKey = testPlugin("openrouter", { refuseMint: true });
    expect(await callModel(env.DB, { openrouter: noKey }, call(), clock)).toMatchObject({ kind: "refused", reason: "credential_failed", fallback: false });
  });

  it("runs the fallback once: a refused fallback is the answer", async () => {
    openrouter.replies.push(refused(429), refused(429));
    expect(await callModel(env.DB, plugins(), call(), clock)).toMatchObject({ kind: "provider_error", status: 429, model: "test-mini", fallback: true });
    expect(openrouter.calls).toHaveLength(2);
  });
});

describe("streamed answers (T118)", () => {
  // What the plug-in bounds a stream at until it ends: the request alone.
  const OPEN = { why: "the stream has not ended", bound: { input: 2000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1000, longPrompt: false }, outputBounded: true };
  const checks = async () => (await env.DB.prepare("SELECT * FROM model_call_checks ORDER BY call_id").all<Record<string, unknown>>()).results;

  it("never fall back once the stream has begun, write the row at its bound as it begins, and update that same row from its last chunk", async () => {
    let end!: (e: StreamEnd) => void;
    const ended = new Promise<StreamEnd>((resolve) => (end = resolve));
    const stream = new ReadableStream<Uint8Array>();
    openrouter.replies.push({ status: 200, body: undefined, stream, ended, unread: OPEN, callId: "gen-s" });
    const outcome = await callModel(env.DB, plugins(), call(), clock);
    expect(outcome).toMatchObject({ kind: "streaming", model: "test-sonnet", fallback: false, status: 200, callId: "gen-s" });
    expect(openrouter.calls).toHaveLength(1);
    // test-sonnet's dearest input-side rate is $7.50, its dearest output $22.50.
    const bound = (2000 * 7.5 + 1000 * 22.5) / 1e6;
    const [open] = await ledger();
    expect(open).toMatchObject({ streamed: 1, usage_source: "none", cost_source: "list_price", input_tokens: 2000, output_tokens: 1000, provider_call_id: "gen-s" });
    expect(open!.cost_usd).toBeCloseTo(bound, 12);
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBeCloseTo(bound, 12);
    // Its check waits past any stream.
    expect(await checks()).toEqual([expect.objectContaining({ call_id: open!.id, state: "pending", next_at: new Date(NOW.getTime() + OPEN_STREAM_CHECK_AFTER_MS).toISOString() })]);

    end({ callId: "gen-s", usage: { input: 10, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 4, reasoning: 2, longPrompt: false, reportedCostUsd: 0.00021 } });
    await (outcome as Extract<typeof outcome, { kind: "streaming" }>).ledgered;
    expect(await ledger()).toEqual([expect.objectContaining({ id: open!.id, streamed: 1, usage_source: "reply", cost_source: "reported", input_tokens: 10, output_tokens: 4, reasoning_tokens: 2, cost_usd: 0.00021, provider_call_id: "gen-s" })]);
    expect(await monthSpend(env.DB, userId, "openrouter", NOW)).toBe(0.00021);
    const [check] = await checks();
    expect(check).toMatchObject({ state: "pending" });
    expect(new Date(check!.next_at as string).getTime() - NOW.getTime()).toBeLessThan(FIRST_CHECK_AFTER_MS + 5_000);
  });

  it("write the check at the end when only the stream carried the call's ID", async () => {
    openrouter.replies.push({ status: 200, body: undefined, stream: new ReadableStream(), unread: OPEN, ended: Promise.resolve({ callId: "gen-late", unread: { ...OPEN, why: "the stream was cut before its last chunk" }, error: { status: 502, name: "HTTP 502", message: "Provider disconnected" } }) });
    const outcome = await callModel(env.DB, plugins(), call(), clock);
    await (outcome as Extract<typeof outcome, { kind: "streaming" }>).ledgered;
    const rows = await ledger();
    expect(rows).toEqual([expect.objectContaining({ status: 502, usage_source: "none", provider_call_id: "gen-late" })]);
    expect(await checks()).toEqual([expect.objectContaining({ call_id: rows[0]!.id, state: "pending" })]);
  });

  it("fall back once when the stream fails before any output, the main row at the failure's status and the caller never handed it", async () => {
    let cancelled = false;
    const failed = new ReadableStream<Uint8Array>({ cancel: () => void (cancelled = true) });
    const usage = { input: 1931, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, longPrompt: false, reportedCostUsd: 0.0001931 };
    let end!: (e: StreamEnd) => void;
    const answer = new ReadableStream<Uint8Array>();
    openrouter.replies.push(
      { status: 200, body: undefined, stream: failed, begun: Promise.resolve(false), unread: OPEN, callId: "gen-e", ended: Promise.resolve({ callId: "gen-e", usage, error: { status: 502, name: "HTTP 502", message: "Provider returned an empty response" } }) },
      { status: 200, body: undefined, stream: answer, begun: Promise.resolve(true), unread: OPEN, callId: "gen-f", ended: new Promise<StreamEnd>((resolve) => (end = resolve)) },
    );
    const outcome = await callModel(env.DB, plugins(), call(), clock);
    expect(outcome).toMatchObject({ kind: "streaming", model: "test-mini", fallback: true, callId: "gen-f" });
    expect((outcome as Extract<typeof outcome, { kind: "streaming" }>).stream).toBe(answer);
    expect(outcome.fellBackFrom).toMatchObject({ kind: "provider_error", model: "test-sonnet", status: 502, failure: { step: "call", status: 502, errorName: "empty_stream", message: "Provider returned an empty response" } });
    expect(cancelled).toBe(true);
    expect(openrouter.calls.map((c) => c.model)).toEqual(["test-sonnet", "test-mini"]);
    end({ callId: "gen-f", usage: { ...usage, input: 40, output: 7, reportedCostUsd: 0.00001 } });
    await (outcome as Extract<typeof outcome, { kind: "streaming" }>).ledgered;
    // The main row keeps what OpenRouter reported for the failed call.
    expect(await ledger()).toEqual([
      expect.objectContaining({ model: "test-sonnet", status: 502, fallback: 0, streamed: 1, usage_source: "reply", cost_source: "reported", input_tokens: 1931, cost_usd: 0.0001931, provider_call_id: "gen-e" }),
      expect.objectContaining({ model: "test-mini", status: 200, fallback: 1, fallback_reason: "refused", streamed: 1, cost_usd: 0.00001 }),
    ]);
  });

  it("name a stream that ends before any output with no error of the provider's an empty reply, a 502, costed at its bound", async () => {
    const cut = { ...OPEN, why: "the stream ended with no usage" };
    openrouter.replies.push({ status: 200, body: undefined, stream: new ReadableStream(), begun: Promise.resolve(false), unread: OPEN, ended: Promise.resolve({ callId: "gen-z", unread: cut }) });
    const outcome = await callModel(env.DB, plugins(), call({ fallback: undefined }), clock);
    expect(outcome).toMatchObject({ kind: "provider_error", status: 502, body: { error: { code: 502, message: "the stream ended before any output" } }, failure: { errorName: "empty_stream" } });
    const [row] = await ledger();
    expect(row).toMatchObject({ status: 502, usage_source: "none", cost_source: "list_price", provider_call_id: "gen-z" });
    expect(row!.cost_usd).toBeCloseTo((2000 * 7.5 + 1000 * 22.5) / 1e6, 12);
  });

  it("are refused by a caller whose request asked for no stream, with the row still written", async () => {
    openrouter.replies.push({ status: 200, body: undefined, stream: new ReadableStream(), unread: OPEN, ended: Promise.resolve({ callId: "gen-x", unread: { why: "the stream was cut before its last chunk", bound: { input: 100, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, longPrompt: false }, outputBounded: true } }) });
    await expect(unstreamed(await callModel(env.DB, plugins(), call(), clock))).rejects.toThrow("answered with one");
    expect(await ledger()).toEqual([expect.objectContaining({ usage_source: "none", input_tokens: 100, provider_call_id: "gen-x" })]);
  });
});

describe("a reply with no readable usage (T118)", () => {
  it("is costed at list price as an upper bound, never $0, and flagged on its row", async () => {
    const bound = { input: 2000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100, longPrompt: false };
    openrouter.replies.push({ status: 200, body: {}, unread: { why: "the reply carried no usage", bound, outputBounded: true }, callId: "gen-u" });
    const outcome = await callModel(env.DB, plugins(), call({ main: mini, fallback: undefined }), clock);
    // test-mini: $0.25 input, $1 output, no cache rows.
    expect(outcome).toMatchObject({ kind: "answered", costUsd: (2000 * 0.25 + 100 * 1) / 1e6 });
    expect(await ledger()).toEqual([expect.objectContaining({ usage_source: "none", cost_source: "list_price", input_tokens: 2000, output_tokens: 100, cost_usd: (2000 * 0.25 + 100 * 1) / 1e6 })]);
  });

  it("is costed at its bound when the generation failed after it began, then falls back; a refusal before any generation stays $0", async () => {
    const bound = { input: 2000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100, longPrompt: false };
    openrouter.replies.push(
      { status: 502, body: { error: { code: 502 } }, error: { name: "HTTP 502", message: "Provider returned error" }, unread: { why: "the generation failed after it began, and the reply carried no usage", bound, outputBounded: true }, callId: "gen-f" },
      refused(429),
    );
    expect(await callModel(env.DB, plugins(), call({ main: mini, fallback: sonnet }), clock)).toMatchObject({ kind: "provider_error", status: 429, fallback: true });
    const [failed, refusal] = await ledger();
    expect(failed).toMatchObject({ status: 502, usage_source: "none", cost_source: "list_price", cost_usd: (2000 * 0.25 + 100 * 1) / 1e6, provider_call_id: "gen-f" });
    expect(refusal).toMatchObject({ status: 429, usage_source: "reply", cost_usd: 0, provider_call_id: null });
  });

  it("adds the fee per search of a model that searches the web on its own", async () => {
    openrouter = testPlugin("openrouter", { searchFees: { "test-mini": 0.01 } });
    const bound = { input: 2000, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100, longPrompt: false };
    openrouter.replies.push({ status: 200, body: {}, unread: { why: "the reply carried no usage", bound, outputBounded: true }, callId: "gen-w" });
    const outcome = await callModel(env.DB, plugins(), call({ main: mini, fallback: undefined }), clock);
    const usd = (2000 * 0.25 + 100 * 1) / 1e6 + 0.01;
    expect(outcome).toMatchObject({ kind: "answered" });
    expect((outcome as { costUsd: number }).costUsd).toBeCloseTo(usd, 12);
    expect(await ledger()).toEqual([expect.objectContaining({ usage_source: "none", cost_source: "list_price", provider_call_id: "gen-w" })]);
    expect((await ledger())[0]!.cost_usd).toBeCloseTo(usd, 12);
  });
});

describe("what is never kept", () => {
  it("logs and stores no prompt, reply or credential", async () => {
    const logged: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, level).mockImplementation((...a) => void logged.push(a.join(" ")));
    openrouter.replies.push(ok({ input: 1, cachedInput: 5, output: 1 }, { reply: "REPLY-BODY-never-stored" }));
    await callModel(env.DB, plugins(), call({ main: mini, fallback: undefined }), clock);
    const stored = JSON.stringify(await dumpEveryTable()) + logged.join("\n");
    for (const secret of [PROMPT, "REPLY-BODY-never-stored", ...openrouter.minted]) expect(stored).not.toContain(secret);
  });
});
