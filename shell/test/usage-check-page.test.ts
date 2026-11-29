// Admin · Usage check (M3 step 12, T118): the page that starts a usage check
// run and shows, for each of its calls, the reply's own usage as the agent
// read it, the app's ledger row and OpenRouter's record, with a verdict for
// each. The run's report and rows here are seeded: the agent's side has its
// own tests (agent/tests/test_usage_check.py), and the live run is M3 step 12.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { CALL_KINDS, handleUsageCheck, pairCalls, parseReport, recordVerdict, replyVerdict, type CheckReport, type UsageCheckEnv } from "../src/agent/usage-check";
import { changeTasks, modelKey, offeredFor, readTaskRoutes, taskById } from "../src/models/tasks";
import { runObjectName } from "../src/objects/run";
import { USAGE_CHECK_PATH } from "../src/paths";
import { esc } from "../src/prices/page";
import { checkDueCalls, readRunCalls, type RunCall } from "../src/proxy/checks";
import { writeConnection } from "../src/proxy/connections";
import { writeLedgerRow, type LedgerRow } from "../src/proxy/ledger";
import SHAPES from "./fixtures/openrouter-usage-shapes.json";
import { failed, finished, runWith } from "./run-fixture";
import { seedPrices, testPlugin, userFor, type TestPlugin } from "./test-plugin";

const ORIGIN = "https://cos.example.com";
const NOW = new Date("2026-11-27T10:00:00Z");
let userId: string;
let openrouter: TestPlugin;

const pageEnv = (): UsageCheckEnv => ({ DB: env.DB, CHIEF: env.CHIEF, RUN: env.RUN, plugins: async () => ({ openrouter }) });
const get = (query = "") => handleUsageCheck(new Request(`${ORIGIN}${USAGE_CHECK_PATH}${query}`), pageEnv(), userId);

// The documented streamed reply's usage, from its last chunk
// (fixtures/openrouter-usage-shapes.json).
const STREAM_USAGE = JSON.parse(SHAPES.streamedReply.sse.split("\n").find((l) => l.includes('"usage"'))!.slice("data:".length)).usage as Record<string, unknown>;

const row = (over: Partial<RunCall> = {}): RunCall => ({
  id: 1, at: NOW.toISOString(), model: "test-sonnet", status: 200, streamed: true, usageSource: "reply", outputUnbounded: false, callId: "gen-abc123", costSource: "reported",
  row: { inputTokens: 94, cachedInputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 100, outputTokens: 2, reasoningTokens: 0, costUsd: 0.95 },
  ...over,
});

beforeEach(async () => {
  await seedPrices();
  userId = (await userFor("owner-sub")).id;
  openrouter = testPlugin();
  await writeConnection(env.DB, userId, openrouter, { method: "oauth_pkce", key_hash: "a".repeat(64) }, NOW);
});

describe("each call's verdicts", () => {
  it("finds the row matching every token count and the cost of the reply", () => {
    expect(replyVerdict({ kind: "streamed", streamed: true, status: 200, id: "gen-abc123", usage: STREAM_USAGE }, row())).toEqual({ ok: true, text: "Every token count and the cost match the reply." });
    const off = replyVerdict({ kind: "streamed", streamed: true, status: 200, id: "gen-abc123", usage: { ...STREAM_USAGE, cost: 0.96 } }, row({ row: { ...row().row, outputTokens: 3 } }));
    expect(off).toEqual({ ok: false, text: "Differs: output tokens 2 in the reply, 3 in the row; cost $0.96 in the reply, $0.95 in the row." });
  });

  it("checks ADK's reading on tokens alone, since ADK passes on no cost", () => {
    const adk = { prompt_tokens: 194, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
    expect(replyVerdict({ kind: "connector_stream", streamed: true, status: 200, usage: adk, read_by: "adk" }, row({ row: { ...row().row, cacheWrite1hTokens: 0, inputTokens: 194 } })).text).toBe(
      "Every token count matches the reply (ADK passes on no cost).",
    );
  });

  it("passes a reply with no usage only when its row is not $0, and says where the row's figures came from", () => {
    const cut = { kind: "cut", streamed: true, status: 200, id: "gen-cut", usage: null };
    expect(replyVerdict(cut, row({ usageSource: "none", row: { ...row().row, costUsd: 0.0421 } }))).toEqual({ ok: true, text: "No usage in the reply. The row holds $0.0421, from an upper bound at list price, until OpenRouter's record replaces it." });
    expect(replyVerdict(cut, row({ usageSource: "generation", row: { ...row().row, costUsd: 0.002 } })).text).toContain("from OpenRouter's record of the call");
    expect(replyVerdict(cut, row({ usageSource: "none", row: { ...row().row, costUsd: 0 } })).ok).toBe(false);
  });

  it("expects no row for a call the proxy refused before OpenRouter, and flags a missing one otherwise", () => {
    expect(replyVerdict({ kind: "plain", streamed: false, status: 402, error: "budget_spent: …", error_type: "budget_spent" }, undefined).ok).toBe(true);
    expect(replyVerdict({ kind: "plain", streamed: false, status: 409, error: "no_model: …", error_type: "no_model" }, undefined).ok).toBe(true);
    // Every saved model left out of the user's allowed list: no call, so no row.
    expect(replyVerdict({ kind: "plain", streamed: false, status: 403, error: "models_blocked: …", error_type: "models_blocked" }, undefined)).toEqual({ ok: true, text: "Blocked by your OpenRouter settings before any call: no row." });
    expect(replyVerdict({ kind: "plain", streamed: false, status: 200, id: "gen-1", usage: STREAM_USAGE }, undefined)).toEqual({ ok: false, text: "The app wrote no row for this call." });
    // OpenRouter's own refusal always has its row.
    expect(replyVerdict({ kind: "plain", streamed: false, status: 429, error: "Rate limited" }, undefined)).toEqual({ ok: false, text: "The app wrote no row for this call." });
  });

  it("passes OpenRouter's refusal when its row holds $0 and no generation ID", () => {
    const refusal = row({ status: 429, streamed: false, callId: null, row: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0 } });
    expect(replyVerdict({ kind: "plain", streamed: false, status: 429, error: "Rate limited" }, refusal)).toEqual({ ok: true, text: "Refused by OpenRouter (status 429) before it began: the row holds $0 and no generation ID." });
    expect(recordVerdict(refusal)).toBeUndefined();
  });

  it("reads the check of each row", () => {
    expect(recordVerdict(row({ check: { state: "pending", attempts: 1 } }))?.text).toBe("Not read yet (1 try so far): reload in a minute.");
    expect(recordVerdict(row({ check: { state: "agrees", attempts: 1 } }))).toEqual({ ok: true, text: "Agrees with the row." });
    expect(recordVerdict(row({ check: { state: "differs", attempts: 1, differences: { cost_usd: [0.95, 0.96], prompt_tokens: [7500, 7400] } } }))).toEqual({
      ok: false,
      text: "Differs: Cost: $0.95 in the row, $0.96 at OpenRouter; Input tokens: 7,500 in the row, 7,400 at OpenRouter.",
    });
    expect(recordVerdict(row({ callId: null }))).toBeUndefined();
  });
});

describe("pairing the agent's calls with the run's rows", () => {
  const rows = [row({ id: 1, callId: "gen-connector" }), row({ id: 2, callId: "gen-2" }), row({ id: 3, callId: "gen-3" })];

  it("pairs by generation ID, the connector's call (which sees none) by order, and leaves a refused call without a row", () => {
    const report: CheckReport = {
      task: "match",
      calls: [
        { kind: "connector_stream", streamed: true, status: 200, usage: {}, read_by: "adk" },
        { kind: "streamed", streamed: true, status: 200, id: "gen-3", usage: {} },
        { kind: "plain", streamed: false, status: 402, error: "budget_spent", error_type: "budget_spent" },
        { kind: "cut", streamed: true, status: 200, id: "gen-2", usage: null },
      ],
    };
    expect(pairCalls(report, rows).map((p) => [p.kind, p.row?.id])).toEqual([
      ["connector_stream", 1],
      ["streamed", 3],
      ["plain", undefined],
      ["cut", 2],
    ]);
  });

  it("pairs a call OpenRouter refused with its row, in order, and leaves only the proxy's own refusal without one", () => {
    const refusedRow = row({ id: 4, status: 429, callId: null });
    const report: CheckReport = {
      task: "match",
      calls: [
        { kind: "plain", streamed: false, status: 402, error: "budget_spent", error_type: "budget_spent" },
        { kind: "streamed", streamed: true, status: 429, error: "Rate limited" },
        { kind: "cut", streamed: true, status: 200, id: "gen-2", usage: null },
      ],
    };
    expect(pairCalls(report, [row({ id: 2, callId: "gen-2" }), refusedRow]).map((p) => [p.kind, p.row?.id])).toEqual([
      ["plain", undefined],
      ["streamed", 4],
      ["cut", 2],
    ]);
  });

  it("shows rows the agent did not report as other calls", () => {
    expect(pairCalls(undefined, rows).map((p) => p.kind)).toEqual(["other", "other", "other"]);
    expect(parseReport("not json")).toBeUndefined();
  });
});

describe("the page", () => {
  it("names each kind of call, and with no task routed to a model sends the user to choose one", async () => {
    const html = await (await get()).text();
    for (const kind of Object.values(CALL_KINDS)) expect(html).toContain(esc(kind));
    expect(html).not.toContain('<form method="post">');
    expect(html).toContain('No task has a model to call yet. Choose one on <a href="/chief-of-staff/models/setup/tasks">Model for each task</a> first.');
  });

  it("offers only tasks with a model, the first of them picked", async () => {
    const { offered } = await readTaskRoutes(env.DB, { openrouter }, userId);
    const [model, fallback] = offeredFor(taskById("extract")!, offered);
    expect(await changeTasks(env.DB, { openrouter }, userId, [{ task: "extract", main: modelKey(model!), fallback: fallback ? modelKey(fallback) : "" }], NOW)).toBeUndefined();
    const html = await (await get()).text();
    expect(html).toContain('<option value="match" disabled>Matching questions: no model chosen</option>');
    expect(html).toContain(`<option value="extract" selected>Extracting facts: ${model!.model}</option>`);
  });

  it("refuses a post from another origin, and a task the app does not have", async () => {
    const post = (body: string, origin = ORIGIN) =>
      handleUsageCheck(new Request(`${ORIGIN}${USAGE_CHECK_PATH}`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body }), pageEnv(), userId);
    expect((await post("task=match", "https://elsewhere.example.com")).status).toBe(403);
    expect((await post("task=nope")).status).toBe(400);
  });

  it("shows a run's calls: the agent's reading, the app's row and OpenRouter's record", async () => {
    const runId = crypto.randomUUID();
    const stub = env.RUN.getByName(runObjectName(userId, runId));
    await stub.begin({ userId, runId, type: "usage_check", imageTag: "agent-v0.2.0-1" }, NOW);
    const report: CheckReport = { task: "match", calls: [{ kind: "streamed", streamed: true, status: 200, id: "gen-abc123", usage: STREAM_USAGE }] };
    const base = `http://sessions.cos/apps/chief_of_staff/users/${userId}/sessions`;
    const created = await stub.sessions(new Request(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: runId, state: {} }) }));
    const { lastUpdateTime } = await created.json<{ lastUpdateTime: number }>();
    const event = { id: "e1", invocationId: "inv-1", author: "usage_check", timestamp: lastUpdateTime + 1, content: { role: "model", parts: [{ text: JSON.stringify(report) }] } };
    expect((await stub.sessions(new Request(`${base}/${runId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event, lastUpdateTime }) }))).status).toBe(200);
    const ledger: LedgerRow = {
      userId, at: NOW, task: "match", site: "none", runId, provider: "openrouter", model: "test-sonnet", region: "global", pluginVersion: "test", status: 200,
      inputTokens: 94, cachedInputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 100, outputTokens: 2, reasoningTokens: 0, longPrompt: false, durationMs: 900,
      costUsd: 0.95, costSource: "reported", usageSource: "reply", outputUnbounded: false, streamed: true, providerCallId: "gen-abc123", costedConservatively: {},
    };
    await writeLedgerRow(env.DB, ledger);
    let html = await (await get(`?run=${runId}`)).text();
    expect(html).toContain("Streamed, no caching");
    expect(html).toContain("in 194 (cached 0, written 100) · out 2 (reasoning 0) · $0.95");
    expect(html).toContain("Every token count and the cost match the reply.");
    expect(html).toContain("Not read yet (0 tries so far)");
    // Once the check has read OpenRouter's record.
    openrouter.records["gen-abc123"] = { promptTokens: 194, completionTokens: 2, cachedTokens: 0, reasoningTokens: 0, costUsd: 0.95, streamed: true, cancelled: false };
    await checkDueCalls(env.DB, async () => ({ openrouter }), new Date(NOW.getTime() + 60_000));
    expect((await readRunCalls(env.DB, userId, runId))[0]!.check).toMatchObject({ state: "agrees", record: { promptTokens: 194, streamed: true, cancelled: false } });
    html = await (await get(`?run=${runId}`)).text();
    expect(html).toContain("in 194 (cached 0) · out 2 (reasoning 0) · $0.95 · streamed");
    expect(html).toContain("Agrees with the row.");
  });

  it("shows why a run's step failed, from the step its container ended", async () => {
    const refused = { outcome: "failed", error: { kind: "model_refused", message: "budget_spent: model budget reached" } };
    const { runId, stub, begin } = await runWith(() => refused, { type: "usage_check", text: "match" }, { userId });
    await begin();
    await failed(stub);
    const html = await (await get(`?run=${runId}`)).text();
    expect(html).toContain("The run failed: model_refused: budget_spent: model budget reached");
  });

  it("says a run failed because both of its task's models are blocked by the user's OpenRouter settings, with Choose another", async () => {
    const message = "models_blocked: Both models for Matching questions are blocked by your OpenRouter settings. Choose another model for it on Models › Setup › Model for each task (/chief-of-staff/models/setup/tasks).";
    const { runId, stub, begin } = await runWith(() => ({ outcome: "failed", error: { kind: "model_refused", message } }), { type: "usage_check", text: "match" }, { userId });
    await begin();
    await failed(stub);
    const html = await (await get(`?run=${runId}`)).text();
    expect(html).toContain(
      `<div class="banner warn" role="alert">Both models for Matching questions are blocked by your OpenRouter settings. <a href="/chief-of-staff/models/setup/tasks#task-match">Choose another</a></div>`,
    );
  });

  it("refuses a run id that is not one of the user's usage check runs", async () => {
    const runId = crypto.randomUUID();
    await env.RUN.getByName(runObjectName(userId, runId)).begin({ userId, runId, type: "proof", imageTag: "agent-v0.2.0-1" }, NOW);
    expect(await (await get(`?run=${runId}`)).text()).toContain("No usage check run of yours with that id.");
    expect((await get("?run=../x")).status).toBe(400);
  });
});
