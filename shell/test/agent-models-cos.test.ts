// models.cos end to end through M2's pipeline: a container's chat-completions
// request, naming only its task, reaches the model the run's user chose for
// that task through the real OpenRouter plug-in (against a stand-in
// OpenRouter), with the user's own key, the budget stop and a ledger row
// carrying the run. Every model is picked from the fixture's list by the
// app's own rules, never named.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { answerModels } from "../src/agent/cos";
import type { CosProps } from "../src/agent/names";
import { changeTasks, modelKey, offeredFor, readTaskRoutes, taskById, type Offered } from "../src/models/tasks";
import { refreshPrices } from "../src/prices/refresh";
import { readCurrentCatalog } from "../src/prices/store";
import { providerPlugins } from "../src/providers/index";
import { handleProviders } from "../src/providers/page";
import { vaultSecrets } from "../src/providers/secrets";
import { setBudget } from "../src/proxy/budgets";
import { writeLedgerRow } from "../src/proxy/ledger";
import { chatReply, fakeFetch, ISSUED_KEY, type Sent } from "./fake-sources";
import SHAPES from "./fixtures/openrouter-usage-shapes.json";
import { userFor, VAULT_KEY } from "./test-plugin";

const NOW = new Date("2026-11-27T10:00:00Z");
const ORIGIN = "https://cos.example.com";
const ENV = { APP_ORIGIN: ORIGIN, VAULT_KEY };

let userId: string;
let fetcher: ReturnType<typeof fakeFetch>;
let main: Offered;

const plugins = async () => providerPlugins(ENV, vaultSecrets(env.DB, ENV), await readCurrentCatalog(env.DB), fetcher);
const chatSent = () => fetcher.sent.filter((s) => s.url.endsWith("/chat/completions"));
const props = (over: Partial<CosProps> = {}): CosProps => ({ run: "run-0001", object: "obj-1", user: userId, ...over });

// What the image's LiteLLM connector sends (agent/cos_agent/models.py).
const fromContainer = (body: Record<string, unknown>) =>
  new Request("http://models.cos/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer none" },
    body: JSON.stringify(body),
  });
// Work models.cos keeps the Worker alive for (a streamed call's ledger row).
let pending: Promise<unknown>[] = [];
const deps = () => ({ db: env.DB, plugins, now: () => NOW, waitUntil: (work: Promise<unknown>) => void pending.push(work) });
const ask = (body: Record<string, unknown>, p: CosProps = props()) => answerModels(fromContainer(body), p, deps());
const question = { model: "match", messages: [{ role: "system", content: "Reply with the fact." }, { role: "user", content: "Which fact?" }] };

beforeEach(async () => {
  fetcher = fakeFetch({
    chat: (s: Sent) => chatReply({ model: (s.body as { model: string }).model, id: "gen-cos-1", choices: [{ message: { role: "assistant", content: "Used SQL daily for 4 years" } }] }, { prompt_tokens: 40, completion_tokens: 7, cost: 0.0000101 }),
  });
  await refreshPrices({ db: env.DB, fetcher, now: new Date("2026-11-27T06:00:00Z") });
  userId = (await userFor("owner-sub")).id;
  // Connect OpenRouter as a user does: the consent page, then back.
  const handle = async (request: Request) =>
    handleProviders(request, { db: env.DB, plugins: await plugins(), readPlugins: plugins, secrets: vaultSecrets(env.DB, ENV), userId, viewer: "owner", appOrigin: ORIGIN, now: NOW, fetcher });
  const base = `${ORIGIN}/chief-of-staff/models/setup/providers`;
  const auth = new URL((await handle(new Request(`${base}/openrouter/connect`, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams() }))).headers.get("location")!);
  await handle(new Request(`${base}/openrouter/consented?code=code-1&state=${auth.searchParams.get("state")}`));
  const { offered } = await readTaskRoutes(env.DB, await plugins(), userId);
  const [first, second] = offeredFor(taskById("match")!, offered).filter((m) => !m.free) as [Offered, Offered];
  main = first;
  expect(await changeTasks(env.DB, await plugins(), userId, [{ task: "match", main: modelKey(first), fallback: modelKey(second) }], NOW)).toBeUndefined();
  await setBudget(env.DB, userId, "openrouter", 5, "typed", NOW);
  fetcher.sent.length = 0;
  pending = [];
});

describe("models.cos", () => {
  it("sends the task's call to the model the user chose, with the user's own key, and passes OpenRouter's reply back", async () => {
    const response = await ask({ ...question, max_tokens: 50 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: "gen-cos-1", choices: [{ message: { content: "Used SQL daily for 4 years" } }] });
    const [sent] = chatSent();
    expect(chatSent()).toHaveLength(1);
    expect(sent!.body).toMatchObject({ model: main.model, messages: question.messages, max_tokens: 50 });
    // The key OpenRouter issued the user, from their vault: never the container's word.
    expect(sent!.headers.authorization).toBe(`Bearer ${ISSUED_KEY}`);
    const rows = (await env.DB.prepare("SELECT task, run_id, model, cost_usd FROM model_calls WHERE user_id = ?").bind(userId).all()).results;
    expect(rows).toEqual([{ task: "match", run_id: "run-0001", model: main.model, cost_usd: 0.0000101 }]);
  });

  it("leaves routing to the shell: the container cannot name a model, a provider or plug-ins", async () => {
    await ask({ ...question, models: ["someone/else"], route: "fallback", provider: { order: ["x"] }, plugins: [{ id: "web" }] });
    const body = chatSent()[0]!.body as Record<string, unknown>;
    expect(body.model).toBe(main.model);
    expect(body).not.toHaveProperty("models");
    expect(body).not.toHaveProperty("route");
    expect(body).not.toHaveProperty("plugins");
    expect(body.provider).toBeUndefined();
  });

  it("refuses a spent budget before any request reaches OpenRouter", async () => {
    await writeLedgerRow(env.DB, {
      userId, at: NOW, task: "match", site: "none", provider: "openrouter", model: main.model, region: "global", pluginVersion: "x", status: 200,
      inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1, longPrompt: false, durationMs: 1, costUsd: 5, costSource: "reported", usageSource: "reply", outputUnbounded: false, streamed: false, reasoningTokens: 0, costedConservatively: {},
    });
    const response = await ask(question);
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ error: { type: "budget_spent" } });
    expect(chatSent()).toHaveLength(0);
  });

  it("refuses what it cannot route, sending nothing", async () => {
    expect((await ask({ ...question, model: "openai/gpt-x" })).status).toBe(400);
    expect((await ask({ model: "match" })).status).toBe(400);
    const noChoice = await ask({ ...question, model: "score" });
    expect(noChoice.status).toBe(409);
    expect(await noChoice.json()).toMatchObject({ error: { type: "no_model" } });
    const noUser = await ask(question, props({ user: undefined }));
    expect(noUser.status).toBe(403);
    expect(chatSent()).toHaveLength(0);
  });

  it("answers its ping with the run it serves", async () => {
    const response = await answerModels(new Request("http://models.cos/v1/ping"), props(), deps());
    expect(await response.json()).toEqual({ name: "models.cos", run: "run-0001" });
  });
});

// OpenRouter's documented stream shapes and the agent's captured request
// (fixtures/openrouter-usage-shapes.json, labelled there).
const sseReply = (sse: string) => new Response(sse, { headers: { "content-type": "text/event-stream" } });
const rowOf = async () =>
  (await env.DB.prepare(
    `SELECT m.status, m.streamed, m.usage_source, m.input_tokens, m.cached_input_tokens, m.cache_write_tokens, m.cache_write_1h_tokens,
       m.output_tokens, m.reasoning_tokens, m.cost_usd, m.cost_source, m.provider_call_id, c.state, c.next_at
     FROM model_calls m LEFT JOIN model_call_checks c ON c.call_id = m.id WHERE m.user_id = ? ORDER BY m.id`,
  ).bind(userId).all<Record<string, unknown>>()).results;

describe("models.cos: streamed calls (T118)", () => {
  it("passes OpenRouter's stream through byte for byte, and writes the row from its last chunk once it ends", async () => {
    fetcher = fakeFetch({ chat: () => sseReply(SHAPES.streamedReply.sse) });
    const response = await ask(SHAPES.agentStreamRequest.body);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    // The row is written as the stream begins, at its bound, never $0.
    const [open] = await rowOf();
    expect(open).toMatchObject({ status: 200, streamed: 1, usage_source: "none", cost_source: "list_price", provider_call_id: null, state: null });
    expect(open!.cost_usd as number).toBeGreaterThan(0);
    expect(await response.text()).toBe(SHAPES.streamedReply.sse);
    await Promise.all(pending);
    const sent = chatSent()[0]!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ model: main.model, stream: true, stream_options: { include_usage: true } });
    // prompt_tokens 194 counts the 100 cache writes; with no breakpoint in the
    // request they are counted as 1-hour writes, the dearer kind.
    expect(await rowOf()).toEqual([
      expect.objectContaining({
        status: 200, streamed: 1, usage_source: "reply", input_tokens: 94, cached_input_tokens: 0, cache_write_tokens: 0, cache_write_1h_tokens: 100,
        output_tokens: 2, cost_usd: 0.95, cost_source: "reported", provider_call_id: "gen-abc123", state: "pending", next_at: expect.any(String),
      }),
    ]);
  });

  it("counts cache writes as the kind the request's breakpoints asked for", async () => {
    fetcher = fakeFetch({ chat: () => sseReply(SHAPES.streamedReply.sse) });
    await (await ask(SHAPES.agentCacheRequest.body)).text();
    const fiveMinute = structuredClone(SHAPES.agentCacheRequest.body) as { messages: Array<{ cache_control?: { ttl?: string } }> };
    for (const m of fiveMinute.messages) delete m.cache_control!.ttl;
    await (await ask(fiveMinute as unknown as Record<string, unknown>)).text();
    await Promise.all(pending);
    const [hour, five] = await rowOf();
    expect([hour!.cache_write_tokens, hour!.cache_write_1h_tokens]).toEqual([0, 100]);
    expect([five!.cache_write_tokens, five!.cache_write_1h_tokens]).toEqual([100, 0]);
  });

  it("stops the call at OpenRouter when the container closes the stream early, and never records it as $0", async () => {
    let cancelled = false;
    const first = SHAPES.streamedReply.sse.split("\n\n").slice(0, 2).join("\n\n") + "\n\n";
    fetcher = fakeFetch({
      chat: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(first));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "text/event-stream", "x-generation-id": "gen-cut-1" } },
        ),
    });
    const response = await ask({ ...question, stream: true, max_tokens: 1200 });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("Used SQL");
    await reader.cancel();
    await Promise.all(pending);
    expect(cancelled).toBe(true);
    const [row] = await rowOf();
    // An upper bound: a token for every byte of the request as sent, and the
    // request's own cap on output, at list price until OpenRouter's record
    // replaces it.
    const sentBytes = new TextEncoder().encode(JSON.stringify(chatSent()[0]!.body)).length;
    expect(row).toMatchObject({ status: 200, streamed: 1, usage_source: "none", cost_source: "list_price", input_tokens: sentBytes, output_tokens: 1200, provider_call_id: "gen-cut-1", state: "pending" });
    expect(row!.cost_usd as number).toBeGreaterThan(0);
  });

  it("records a failure after output reached the container as the row's status, with no fallback", async () => {
    // The first chunk, with output, reaches the container before OpenRouter's
    // mid-stream error is sent.
    const [first, error] = SHAPES.midStreamError.sse.split(/(?<=\n\n)/) as [string, string];
    let rest!: () => void;
    fetcher = fakeFetch({
      chat: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(first));
              rest = () => {
                controller.enqueue(new TextEncoder().encode(error));
                controller.close();
              };
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const response = await ask({ ...question, stream: true });
    // The container already has its 200 and the output; the stream then
    // carries OpenRouter's error, and nothing falls back.
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
    rest();
    let tail = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) tail += new TextDecoder().decode(r.value);
    expect(tail).toContain("Provider disconnected unexpectedly");
    await Promise.all(pending);
    expect(chatSent()).toHaveLength(1);
    const [row] = await rowOf();
    expect(row).toMatchObject({ status: 502, streamed: 1, usage_source: "none", provider_call_id: "cmpl-abc123", state: "pending" });
    expect(row!.cost_usd as number).toBeGreaterThan(0);
  });

  it("bounds an unstreamed reply whose generation failed after it began, never $0, and checks it; a refusal before any generation stays $0 with no ID", async () => {
    fetcher = fakeFetch({
      chat: (s: Sent) =>
        (s.body as { model: string }).model === main.model
          ? Response.json({ id: "gen-fail-1", error: { code: 502, message: "Provider returned error" } }, { headers: { "x-generation-id": "gen-fail-1" } })
          : Response.json({ error: { code: 429, message: "Rate limited" } }, { status: 429, headers: { "x-generation-id": "gen-refused-1" } }),
    });
    await ask(question);
    const rows = await rowOf();
    expect(rows[0]).toMatchObject({ status: 502, streamed: 0, usage_source: "none", cost_source: "list_price", provider_call_id: "gen-fail-1", state: "pending" });
    expect(rows[0]!.cost_usd as number).toBeGreaterThan(0);
    for (const refusal of rows.slice(1)) expect(refusal).toMatchObject({ status: 429, usage_source: "reply", cost_usd: 0, provider_call_id: null, state: null });
  });

  it("writes the row from an unstreamed reply as before, now with its reasoning tokens", async () => {
    fetcher = fakeFetch({
      chat: () => chatReply({ id: "gen-r-1" }, { prompt_tokens: 40, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 22 }, cost: 0.00002 }),
    });
    await ask(question);
    expect(pending).toEqual([]);
    expect(await rowOf()).toEqual([expect.objectContaining({ streamed: 0, usage_source: "reply", output_tokens: 30, reasoning_tokens: 22, provider_call_id: "gen-r-1", state: "pending" })]);
  });
});

// The M3 live run of 2026-11-29: a step's streamed call to its main model
// opened 200 and then failed with "Provider returned an empty response"
// before any output, and the step failed instead of falling back. A stream
// that fails or ends before any output now goes once to the task's fallback
// within the same call, and the container sees only the fallback's reply.
describe("models.cos: a streamed call that fails before any output falls back", () => {
  const chunk = (body: Record<string, unknown>) => `data: ${JSON.stringify({ id: "gen-empty-1", object: "chat.completion.chunk", created: 1764400000, model: "maker/main", ...body })}\n\n`;
  // OpenRouter's first chunk carries the role and no text.
  const opening = ": OPENROUTER PROCESSING\n\n" + chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
  const emptyResponseError = opening + chunk({ error: { code: 502, message: "Provider returned an empty response" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] });
  const noContent =
    opening +
    chunk({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 1931, completion_tokens: 0, total_tokens: 1931, cost: 0.0001931 } }) +
    "data: [DONE]\n\n";
  const calls = async () =>
    (await env.DB.prepare("SELECT model, status, fallback, fallback_reason, streamed, usage_source, cost_source, input_tokens, cost_usd, provider_call_id FROM model_calls WHERE user_id = ? ORDER BY id").bind(userId).all<Record<string, unknown>>()).results;
  const latest = async (model: string) =>
    env.DB.prepare("SELECT state, result FROM model_latest_tests WHERE user_id = ? AND model = ?").bind(userId, model).first<{ state: string; result: string }>();
  // The main model's stream is `failing`; the fallback's is OpenRouter's documented stream.
  const mainFails = (failing: string, fallback: string = SHAPES.streamedReply.sse) =>
    fakeFetch({ chat: (s: Sent) => sseReply((s.body as { model: string }).model === main.model ? failing : fallback) });

  it("goes to the fallback when the stream opens 200 and then errors with an empty response", async () => {
    fetcher = mainFails(emptyResponseError);
    const response = await ask(SHAPES.agentStreamRequest.body);
    // One completed reply, the fallback's, byte for byte.
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SHAPES.streamedReply.sse);
    await Promise.all(pending);
    const [toMain, toFallback] = chatSent().map((s) => (s.body as { model: string }).model);
    expect(chatSent()).toHaveLength(2);
    expect(toMain).toBe(main.model);
    expect(toFallback).not.toBe(main.model);
    const [failed, answered] = await calls();
    // The main call's row: failed, and costed at its bound (never $0) until
    // OpenRouter's record of the call replaces it.
    expect(failed).toMatchObject({ model: main.model, status: 502, fallback: 0, streamed: 1, usage_source: "none", cost_source: "list_price", provider_call_id: "gen-empty-1" });
    expect(failed!.cost_usd as number).toBeGreaterThan(0);
    expect(answered).toMatchObject({ model: toFallback, status: 200, fallback: 1, fallback_reason: "refused", streamed: 1, usage_source: "reply", cost_usd: 0.95 });
    // The main model's row shows Failed when used, in OpenRouter's words.
    const mark = await latest(main.model);
    expect(mark?.state).toBe("failed");
    expect(JSON.parse(mark!.result)).toMatchObject({ used: true, reply: { status: 502, message: "Provider returned an empty response" } });
  });

  it("goes to the fallback when the stream ends with no content, keeping the main call's reported cost", async () => {
    fetcher = mainFails(noContent);
    const response = await ask(SHAPES.agentStreamRequest.body);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SHAPES.streamedReply.sse);
    await Promise.all(pending);
    expect(chatSent()).toHaveLength(2);
    const [failed, answered] = await calls();
    expect(failed).toMatchObject({ model: main.model, status: 502, fallback: 0, streamed: 1, usage_source: "reply", cost_source: "reported", input_tokens: 1931, cost_usd: 0.0001931, provider_call_id: "gen-empty-1" });
    expect(answered).toMatchObject({ status: 200, fallback: 1, fallback_reason: "refused" });
    const mark = await latest(main.model);
    expect(mark?.state).toBe("failed");
    expect(JSON.parse(mark!.result)).toMatchObject({ used: true, reply: { status: 502, errorName: "empty_stream" } });
  });

  it("falls back only once: a fallback that fails the same way is the container's answer, an error and no stream", async () => {
    fetcher = mainFails(emptyResponseError, noContent);
    const response = await ask(SHAPES.agentStreamRequest.body);
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: { code: 502, message: "the stream ended before any output" } });
    expect(chatSent()).toHaveLength(2);
    expect((await calls()).map((c) => [c.status, c.fallback])).toEqual([[502, 0], [502, 1]]);
  });
});
