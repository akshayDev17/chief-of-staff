import { describe, expect, it } from "vitest";
import { parseHosts, parseModels } from "../src/prices/openrouter";
import { maxOutputOver } from "../src/prices/tiers";
import {
  accountOf,
  cacheWriteKind,
  challengeOf,
  classify,
  keyUsageFromBody,
  openrouterPlugin,
  passStream,
  readGeneration,
  readStreamLine,
  recordFromBody,
  sha256Hex,
  TEST_MAX_TOKENS,
  unreadBound,
  usageFromReply,
  type StreamSeen,
} from "../src/providers/openrouter";
import type { SecretStore } from "../src/providers/secrets";
import { ConnectProblem, ProviderRefusal } from "../src/proxy/plugin";
import { chatReply, fakeFetch, ISSUED_KEY, keyReply, MODELS } from "./fake-sources";
import SHAPES from "./fixtures/openrouter-usage-shapes.json";

const NOW = new Date("2026-11-27T06:00:00Z");
const CATALOG = parseModels(MODELS, NOW).catalog;
const ENV = { APP_ORIGIN: "https://cos.example.com" };

const memorySecrets = (key?: string): SecretStore => {
  const items = new Map<string, string>(key ? [["u1|openrouter|key", key]] : []);
  return {
    put: async (u, p, k, v) => void items.set(`${u}|${p}|${k}`, v),
    read: async (u, p, k) => items.get(`${u}|${p}|${k}`),
    remove: async (u, p, k) => void items.delete(`${u}|${p}|${k}`),
  };
};

describe("Connect OpenRouter: OAuth PKCE", () => {
  it("sends the user to OpenRouter's own page with an S256 challenge, the state, the dated label and the credit limit", async () => {
    const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch());
    const { open, verifier } = await plugin.connect.start({ callbackUrl: "https://cos.example.com/chief-of-staff/models/setup/providers/openrouter/consented", consentState: "s1", creditLimitUsd: 31, now: new Date("2026-11-27T14:05:59Z") });
    const url = new URL(open);
    expect(url.origin + url.pathname).toBe("https://openrouter.ai/auth");
    expect(url.searchParams.get("callback_url")).toBe("https://cos.example.com/chief-of-staff/models/setup/providers/openrouter/consented");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(await challengeOf(verifier));
    expect(url.searchParams.get("state")).toBe("s1");
    // Each Connect mints a new key, so each label names when it was made.
    expect(url.searchParams.get("key_label")).toBe("Chief of staff · 2026-11-27 14:05:59 UTC");
    expect(url.searchParams.get("limit")).toBe("31.00");
    // RFC 7636: 43 to 128 characters of the unreserved set; never sent to the browser.
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(open).not.toContain(verifier);
  });

  it("trades the code and verifier for the key, and keeps only its hash on the record", async () => {
    const fetcher = fakeFetch();
    const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, fetcher);
    const issued = await plugin.connect.finish("the-verifier", new URLSearchParams({ code: "c1", state: "s1" }));
    expect(fetcher.sent[0]).toMatchObject({ url: "https://openrouter.ai/api/v1/auth/keys", method: "POST", body: { code: "c1", code_verifier: "the-verifier", code_challenge_method: "S256" } });
    expect(issued.secret).toBe(ISSUED_KEY);
    expect(issued.fields).toEqual({ method: "oauth_pkce", key_hash: await sha256Hex(ISSUED_KEY) });
    expect(JSON.stringify(issued.fields)).not.toContain(ISSUED_KEY);
    expect(plugin.connect.guide.revokeLinks(issued.fields).map((l) => l.href)).toEqual(["https://openrouter.ai/settings/keys", `https://openrouter.ai/keys/${issued.fields.key_hash}`]);
  });

  it("refuses a return with no code, and an exchange OpenRouter refuses, in plain words", async () => {
    const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch({ keys: () => Response.json({ error: { code: 403, message: "Invalid code or code_verifier" } }, { status: 403 }) }));
    await expect(plugin.connect.finish("v", new URLSearchParams({ state: "s" }))).rejects.toThrow(ConnectProblem);
    await expect(plugin.connect.finish("v", new URLSearchParams({ code: "c" }))).rejects.toThrow(/403 Invalid code or code_verifier.*10 minutes/);
  });
});

describe("the caller", () => {
  it("sends the chosen model alone, with the user's key and the app's attribution, and OpenRouter's own fallback taken out", async () => {
    const fetcher = fakeFetch();
    const plugin = openrouterPlugin(ENV, memorySecrets(ISSUED_KEY), CATALOG, fetcher);
    const credential = await plugin.mintCredential({}, { userId: "u1" });
    const reply = await plugin.call({ credential, connection: {}, model: "openai/gpt-6-luna", location: "global", request: { messages: [], models: ["x/y"], route: "fallback", model: "other" } });
    const sent = fetcher.sent[0]!;
    expect(sent.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent.headers.authorization).toBe(`Bearer ${ISSUED_KEY}`);
    expect(sent.headers["http-referer"]).toBe("https://cos.example.com/chief-of-staff");
    expect(sent.headers["x-openrouter-title"]).toBe("Chief of staff");
    expect(sent.body).toEqual({ messages: [], model: "openai/gpt-6-luna" });
    expect(reply).toMatchObject({ status: 200, callId: "gen-test-0001", usage: { input: 12, output: 2, reportedCostUsd: 0.0000022 } });
  });

  it("sends a router's cap as max_price, with fees per request, image and audio at 0, and keeps out every model that charges per search or per request", async () => {
    const fetcher = fakeFetch();
    const plugin = openrouterPlugin(ENV, memorySecrets(ISSUED_KEY), CATALOG, fetcher);
    expect(plugin.connect.isRouter?.("openrouter/auto")).toBe(true);
    expect(plugin.connect.canCall("openrouter/auto")).toBe(true);
    expect(plugin.connect.isRouter?.("openai/gpt-6-luna")).toBe(false);
    await plugin.call({ credential: "k", connection: {}, model: "openrouter/auto", location: "global", request: { messages: [] }, maxPrice: { inputUsdPerMTok: 3, outputUsdPerMTok: 15 } });
    expect(fetcher.sent[0]!.body).toEqual({
      messages: [],
      model: "openrouter/auto",
      provider: { max_price: { prompt: "3", completion: "15", request: "0", image: "0", audio: "0" } },
      plugins: [{ id: "auto-router", excluded_models: CATALOG.feeModels }],
    });
    expect(CATALOG.feeModels!.length).toBeGreaterThan(0);
    // A call with no cap carries neither.
    await plugin.call({ credential: "k", connection: {}, model: "openai/gpt-6-luna", location: "global", request: { messages: [] } });
    expect(fetcher.sent[1]!.body).toEqual({ messages: [], model: "openai/gpt-6-luna" });
  });

  it("refuses to mint without a key in the vault", async () => {
    const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch());
    await expect(plugin.mintCredential({}, { userId: "u1" })).rejects.toThrow(ProviderRefusal);
  });

  it("reads a refusal's own words, keeping no generation ID for it, and an error inside a 200 as a failure whose usage is unread", async () => {
    const refusing = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch({ chat: () => Response.json({ error: { code: 402, message: "Insufficient credits" } }, { status: 402, headers: { "x-generation-id": "gen-refused" } }) }));
    const refusal = await refusing.call({ credential: "k", connection: {}, model: "openai/gpt-6-luna", location: "global", request: {} });
    expect(refusal).toMatchObject({ status: 402, error: { name: "HTTP 402", message: "Insufficient credits" } });
    expect(refusal.callId).toBeUndefined();
    expect(refusal.unread).toBeUndefined();
    const midway = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch({ chat: () => Response.json({ id: "gen-2", error: { code: 502, message: "Provider returned error" } }) }));
    const reply = await midway.call({ credential: "k", connection: {}, model: "openai/gpt-6-luna", location: "global", request: { messages: [], max_tokens: 9 } });
    expect(reply).toMatchObject({ status: 502, callId: "gen-2", error: { message: "Provider returned error" } });
    expect(reply.usage).toBeUndefined();
    expect(reply.unread).toMatchObject({ why: "the generation failed after it began, and the reply carried no usage", bound: { output: 9 }, outputBounded: true });
    expect(reply.unread!.bound.input).toBeGreaterThan(0);
    const headerOnly = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch({ chat: () => Response.json({ error: { code: 502, message: "Provider returned error" } }, { headers: { "x-generation-id": "gen-3" } }) }));
    expect(await headerOnly.call({ credential: "k", connection: {}, model: "openai/gpt-6-luna", location: "global", request: {} })).toMatchObject({ status: 502, callId: "gen-3" });
  });

  it("reads the account's own model list with the user's key", async () => {
    const fetcher = fakeFetch();
    const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, fetcher);
    const ids = await plugin.connect.readAccountModels(ISSUED_KEY);
    expect(fetcher.sent[0]!.url).toBe("https://openrouter.ai/api/v1/models/user?output_modalities=text");
    expect(ids).not.toContain("anthropic/claude-sonnet-5.5");
    expect(ids).toContain("openai/gpt-6-luna");
    await expect(plugin.connect.readAccountModels("revoked")).rejects.toThrow(ProviderRefusal);
  });
});

describe("usage and cost from the reply", () => {
  it("splits prompt tokens into uncached input, cache reads and cache writes, and takes OpenRouter's own cost", () => {
    const u = usageFromReply({ usage: { prompt_tokens: 10339, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 10318, cache_write_tokens: 0 }, cost: 0.0012 } });
    expect(u).toEqual({ input: 21, cachedInput: 10318, cacheWrite: 0, cacheWrite1h: 0, output: 60, reasoning: 0, longPrompt: false, reportedCostUsd: 0.0012 });
    const writes = usageFromReply({ usage: { prompt_tokens: 194, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 100 }, cost: 0.95 } });
    // Writes from a request with no breakpoint of one kind only are counted
    // as 1-hour writes, the dearer kind; a 5-minute-only request's as 5-minute.
    expect(writes).toMatchObject({ input: 94, cacheWrite: 0, cacheWrite1h: 100 });
    const five = usageFromReply({ usage: { prompt_tokens: 194, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 100 }, cost: 0.95 } }, undefined, "5m");
    expect(five).toMatchObject({ input: 94, cacheWrite: 100, cacheWrite1h: 0 });
  });

  it("adds the upstream cost when the user's account used its own provider key", () => {
    expect(usageFromReply({ usage: { prompt_tokens: 5, completion_tokens: 1, cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } } })?.reportedCostUsd).toBeCloseTo(0.021);
    expect(usageFromReply({ usage: { prompt_tokens: 5, completion_tokens: 1, cost: 0.001, is_byok: false, cost_details: { upstream_inference_cost: 0.02 } } })?.reportedCostUsd).toBe(0.001);
  });

  it("has no reported cost when the reply gives none, and marks a long prompt from the model's threshold", () => {
    const u = usageFromReply({ usage: { prompt_tokens: 150_000, completion_tokens: 1 } }, 100_000);
    expect(u?.reportedCostUsd).toBeUndefined();
    expect(u?.longPrompt).toBe(true);
  });
});

describe("the model list and plain reasons", () => {
  const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch());

  it("caps the Connect test call at a few reply tokens", () => {
    expect(plugin.connect.testRequest("any/model")).toMatchObject({ max_tokens: TEST_MAX_TOKENS });
    expect(TEST_MAX_TOKENS).toBe(16);
  });

  it("reads the account behind the key: never bought credits, who owns the key, its limit and spend", async () => {
    expect(accountOf({ data: { is_free_tier: true, organization_id: null, workspace_id: "ws-1", limit: 10, limit_remaining: 9.65, limit_reset: null, usage: 0.35, usage_monthly: 0.35, free_model_daily_requests: { used: 17, limit: 50, remaining: 33 } } })).toEqual({
      freeTier: true, workspaceId: "ws-1", limitUsd: 10, limitRemainingUsd: 9.65, usageUsd: 0.35, usageMonthlyUsd: 0.35, freeDaily: { used: 17, limit: 50, remaining: 33 },
    });
    expect(accountOf({ data: { is_free_tier: false, organization_id: "org-1", limit: null, limit_remaining: null, usage: 2 } })).toEqual({ freeTier: false, organizationId: "org-1", usageUsd: 2 });
    expect(accountOf({ data: {} })).toBeUndefined();
    expect(accountOf("nope")).toBeUndefined();
    // Read with the key itself, from GET /api/v1/key.
    const fetcher = fakeFetch({ currentKey: () => keyReply({ is_free_tier: true }) });
    const live = openrouterPlugin(ENV, memorySecrets(), CATALOG, fetcher);
    expect(await live.connect.readAccount!(ISSUED_KEY)).toMatchObject({ freeTier: true });
    expect(fetcher.sent[0]).toMatchObject({ url: "https://openrouter.ai/api/v1/key", headers: { authorization: `Bearer ${ISSUED_KEY}` } });
    const down = openrouterPlugin(ENV, memorySecrets(), CATALOG, fakeFetch({ currentKey: () => new Response("down", { status: 500 }) }));
    expect(await down.connect.readAccount!(ISSUED_KEY)).toBeUndefined();
  });

  it("never calls a model that also gives audio, even one listed at $0 a token", () => {
    expect(plugin.connect.canCall("google/lyria-3-clip-preview")).toBe(false);
    // It is not in the model list at all.
    expect(plugin.connect.notCallableReason("google/lyria-3-clip-preview")).toBe("OpenRouter no longer lists it");
  });

  it("names OpenRouter's free-model refusals plainly: the data policy, with its privacy settings, and the daily free limit", () => {
    const policy = classify({ step: "call", status: 404, errorName: "HTTP 404", message: "No endpoints found matching your data policy (Free model training). Configure: https://openrouter.ai/settings/privacy" });
    expect(policy.reason).toBe("no_permission");
    expect(policy.fix).toContain("privacy settings");
    expect(policy.links.map((l) => l.href)).toEqual(["https://openrouter.ai/settings/privacy"]);
    const daily = classify({ step: "call", status: 429, errorName: "HTTP 429", message: "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day" });
    expect(daily.reason).toBe("busy");
    expect(daily.fix).toContain("50 a day until your account has bought at least 10 credits");
    expect(daily.links.map((l) => l.href)).toContain("https://openrouter.ai/docs/api-reference/limits");
  });

  it("says no model fits the settings or the price cap for OpenRouter's guardrails 404, with its settings pages, and keeps an unknown model's 404 as no such model", () => {
    // OpenRouter's own answer to a router capped at $0.01 / $0.01 (2026-11-28).
    const message =
      "No jev-router pool model has an endpoint allowed by your guardrails (https://openrouter.ai/workspaces/default/guardrails), account provider and privacy settings (https://openrouter.ai/settings/privacy), or this request's provider preferences";
    const fit = classify({ step: "call", status: 404, errorName: "HTTP 404", message });
    expect(fit.reason).toBe("no_fit");
    expect(fit.links).toEqual([
      { label: "Allow in settings", href: "https://openrouter.ai/settings/privacy" },
      { label: "Guardrails", href: "https://openrouter.ai/workspaces/default/guardrails" },
    ]);
    // Only an openrouter.ai guardrails page the answer names becomes a link.
    const elsewhere = classify({ step: "call", status: 404, errorName: "HTTP 404", message: message.replace("https://openrouter.ai/workspaces/default/guardrails", "https://evil.example/guardrails") });
    expect(elsewhere.reason).toBe("no_fit");
    expect(elsewhere.links.map((l) => l.href)).toEqual(["https://openrouter.ai/settings/privacy"]);
    expect(classify({ step: "call", status: 404, errorName: "not_found", message: "Model gone/model does not exist" }).reason).toBe("no_such_model");
    expect(classify({ step: "call", status: 404, errorName: "HTTP 404", message: "No endpoints found for gone/model." }).reason).toBe("no_such_model");
  });

  it("calls only what OpenRouter lists and the app can price, with notes", () => {
    expect(plugin.connect.canCall("openai/gpt-6-luna")).toBe(true);
    expect(plugin.connect.canCall("openrouter/auto")).toBe(true);
    expect(plugin.connect.canCall("~openai/gpt-luna-latest")).toBe(false);
    expect(plugin.connect.notCallableReason("gone/model")).toBe("OpenRouter no longer lists it");
    expect(plugin.connect.noToolUse!("mistralai/pixtral-large-2502")).toBe("OpenRouter lists no tool support for it");
    expect(plugin.connect.modelNotes!("anthropic/claude-haiku-5.5")).toEqual(["priced higher from 100,000 prompt tokens"]);
    expect(plugin.connect.modelNotes!("nvidia/nemotron-3.5-content-safety")).toEqual(["OpenRouter retires it on 2026-11-30"]);
  });

  it("maps OpenRouter's statuses to the plain reasons", () => {
    const at = (status: number) => classify({ step: "call", status, errorName: "", message: "" }).reason;
    expect([401, 402, 403, 404, 408, 429, 502, 503, 400, 0].map(at)).toEqual(["not_set_up", "no_credits", "no_permission", "no_such_model", "busy", "busy", "busy", "busy", "refused", "no_reply"]);
    expect(classify({ step: "credential", status: 401, errorName: "no_key", message: "" }).reason).toBe("not_set_up");
  });

  it("reads a streamed call that gave no output as the model's failure, which marks it, where a plain 502 does not", () => {
    const empty = classify({ step: "call", status: 502, errorName: "empty_stream", message: "Provider returned an empty response" });
    expect(empty).toMatchObject({ reason: "refused", fix: expect.stringContaining("empty reply") });
    expect(classify({ step: "call", status: 502, errorName: "empty_stream", message: "the stream ended before any output" }).reason).toBe("refused");
    // Whatever a plain 502 says, even OpenRouter's words for an empty reply, or nothing, it stays busy.
    expect(classify({ step: "call", status: 502, errorName: "HTTP 502", message: "Provider returned an empty response" }).reason).toBe("busy");
    expect(classify({ step: "call", status: 502, errorName: "HTTP 502", message: "Provider disconnected unexpectedly" }).reason).toBe("busy");
    expect(classify({ step: "call", status: 502, errorName: "", message: "" }).reason).toBe("busy");
    // A call that failed before any output for another reason keeps that reason's own.
    expect(classify({ step: "call", status: 402, errorName: "empty_stream", message: "Insufficient credits" }).reason).toBe("no_credits");
    expect(classify({ step: "call", status: 429, errorName: "empty_stream", message: "Rate limited" }).reason).toBe("busy");
  });

  it("says a key's limit is OpenRouter's to raise or reset, with the key's own page", () => {
    const connection = { method: "oauth_pkce", key_hash: "b".repeat(64) };
    const limit = classify({ step: "call", status: 403, errorName: "", message: "Key limit exceeded" }, connection);
    expect(limit.reason).toBe("no_credits");
    expect(limit.fix).toContain("reset period");
    expect(limit.links.map((l) => l.href)).toEqual(["https://openrouter.ai/settings/keys", `https://openrouter.ai/keys/${"b".repeat(64)}`]);
    expect(classify({ step: "call", status: 402, errorName: "", message: "" }, connection).links.map((l) => l.href)).toContain(`https://openrouter.ai/keys/${"b".repeat(64)}`);
    expect(classify({ step: "call", status: 403, errorName: "", message: "Blocked by guardrail" }, connection).reason).toBe("no_permission");
  });

  it("reads the reply's text, or none from a reasoning model that spent its tokens thinking", async () => {
    expect(plugin.connect.replyText(await chatReply().json())).toBe("OK");
    expect(plugin.connect.replyText({ choices: [{ message: { content: "", reasoning: "…" } }] })).toBeUndefined();
  });
});

// T118, against OpenRouter's documented shapes and the agent's captured
// requests (fixtures/openrouter-usage-shapes.json, labelled there).
describe("usage honesty: streams, caches and OpenRouter's own record", () => {
  const seenOf = (sse: string): StreamSeen => {
    const seen: StreamSeen = { done: false, outputBytes: 0 };
    for (const line of sse.split("\n")) readStreamLine(seen, line);
    return seen;
  };

  it("reads a stream's generation ID and its last chunk's usage, skipping OpenRouter's comment lines", () => {
    const seen = seenOf(SHAPES.streamedReply.sse);
    expect(seen).toMatchObject({ id: "gen-abc123", done: true, outputBytes: "Used SQL daily".length });
    expect(usageFromReply({ usage: seen.usage })).toMatchObject({ input: 94, cachedInput: 0, cacheWrite1h: 100, output: 2, reportedCostUsd: 0.95 });
  });

  it("counts a streamed tool call's name and arguments among the bytes of output seen", () => {
    const chunk = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ id: "gen-tool", choices: [{ index: 0, delta, finish_reason: null }] })}`;
    const sse = [
      chunk({ role: "assistant", content: "Ok" }),
      chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_inbox", arguments: "" } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"limit":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: " 10}" } }] }),
    ].join("\n\n");
    const seen = seenOf(sse);
    expect(seen).toMatchObject({ id: "gen-tool", done: false, outputBytes: "Ok".length + "read_inbox".length + '{"limit": 10}'.length });
    expect(unreadBound({ messages: [] }, seen.outputBytes)).toMatchObject({ bound: { output: 25 }, outputBounded: false });
  });

  it("reads a mid-stream error as the call's failure, with no usage", () => {
    const seen = seenOf(SHAPES.midStreamError.sse);
    expect(seen.error).toEqual({ status: 502, name: "HTTP 502", message: "Provider disconnected unexpectedly" });
    expect(seen.usage).toBeUndefined();
    expect(seen.done).toBe(false);
  });

  it("passes a stream through unchanged, and passes a cancel on to the source", async () => {
    const whole = await new Response(passStream(new Response(SHAPES.streamedReply.sse).body!).stream).text();
    expect(whole).toBe(SHAPES.streamedReply.sse);
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(new TextEncoder().encode(SHAPES.midStreamError.sse.split("\n\n")[0] + "\n\n")),
      cancel: () => void (cancelled = true),
    });
    const { stream, seen } = passStream(source);
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(cancelled).toBe(true);
    expect(await seen).toMatchObject({ id: "cmpl-abc123", done: false, outputBytes: 4 });
  });

  // A source that hands out each piece only when the one before was read, so
  // what passStream read ahead is countable.
  const pieces = (parts: string[], end: "close" | "cut" = "close") => {
    let read = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(c) {
        if (read < parts.length) return void c.enqueue(new TextEncoder().encode(parts[read++]!));
        if (end === "cut") c.error(new Error("connection reset"));
        else c.close();
      },
    });
    return { source, read: () => read };
  };
  const data = (body: Record<string, unknown>) => `data: ${JSON.stringify({ id: "gen-b", ...body })}\n\n`;
  const role = data({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
  const text = data({ choices: [{ index: 0, delta: { content: "Used" } }] });
  const usage = data({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 9, completion_tokens: 0, cost: 0.000001 } });

  it("has begun once the stream carries its first output, reading ahead only that far and then passing every byte through", async () => {
    const { source, read } = pieces([": OPENROUTER PROCESSING\n\n", role, text, usage, "data: [DONE]\n\n"]);
    const { stream, begun, seen } = passStream(source);
    expect(await begun).toBe(true);
    // The comment, the role chunk and the first text: held, nothing further.
    expect(read()).toBe(3);
    expect(await new Response(stream).text()).toBe(": OPENROUTER PROCESSING\n\n" + role + text + usage + "data: [DONE]\n\n");
    expect(await seen).toMatchObject({ done: true, outputBytes: 4 });
  });

  it("counts reasoning and a tool call as output, as text is", async () => {
    const reasoning = data({ choices: [{ index: 0, delta: { reasoning: "Think" } }] });
    const tool = data({ choices: [{ index: 0, delta: { tool_calls: [{ function: { name: "lookup", arguments: "" } }] } }] });
    expect(await passStream(pieces([role, reasoning]).source).begun).toBe(true);
    expect(await passStream(pieces([role, tool]).source).begun).toBe(true);
  });

  it("has not begun when the stream errors, ends or is cut before any output, read to its end so its usage is seen", async () => {
    const error = data({ error: { code: 502, message: "Provider returned an empty response" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] });
    const errored = passStream(pieces([role, error, usage]).source);
    expect(await errored.begun).toBe(false);
    expect(await errored.seen).toMatchObject({ error: { status: 502, message: "Provider returned an empty response" }, usage: { prompt_tokens: 9 }, outputBytes: 0 });
    const empty = passStream(pieces([role, usage, "data: [DONE]\n\n"]).source);
    expect(await empty.begun).toBe(false);
    expect(await empty.seen).toMatchObject({ done: true, outputBytes: 0, usage: { prompt_tokens: 9 } });
    const cut = passStream(pieces([role], "cut").source);
    expect(await cut.begun).toBe(false);
    expect(await cut.seen).toMatchObject({ done: false, outputBytes: 0 });
    // An error in the same read as the first output: nothing was handed out, so it has not begun.
    expect(await passStream(new Response(SHAPES.midStreamError.sse).body!).begun).toBe(false);
  });

  it("takes the cache kind from the request's breakpoints, the dearer kind when they are mixed or absent", () => {
    expect(cacheWriteKind(SHAPES.agentCacheRequest.body)).toBe("1h");
    expect(cacheWriteKind(SHAPES.agentStreamRequest.body)).toBe("1h");
    expect(cacheWriteKind({ cache_control: { type: "ephemeral" }, messages: [] })).toBe("5m");
    expect(cacheWriteKind({ messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }] }] })).toBe("5m");
    expect(cacheWriteKind({ cache_control: { type: "ephemeral" }, messages: [{ role: "system", content: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] })).toBe("1h");
  });

  it("reads reasoning tokens as part of the output", () => {
    const u = usageFromReply({ usage: { prompt_tokens: 40, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 22 }, cost: 0.00002 } });
    expect(u).toMatchObject({ output: 30, reasoning: 22 });
  });

  it("bounds a reply with no usage from above: a token a byte of the request, and the output cap, else the model's most output", () => {
    const request = { model: "m", messages: [{ role: "user", content: "héllo" }], max_tokens: 50 };
    const bytes = new TextEncoder().encode(JSON.stringify(request)).length;
    expect(unreadBound(request, 10)).toEqual({ bound: { input: bytes, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 50, longPrompt: false }, outputBounded: true });
    expect(unreadBound(request, 10, { maxOutput: 64_000 }).bound.output).toBe(50);
    expect(unreadBound({ ...request, max_tokens: undefined }, 80, { maxOutput: 64_000 })).toMatchObject({ bound: { output: 64_000 }, outputBounded: true });
    expect(unreadBound({ ...request, max_tokens: undefined }, 80)).toMatchObject({ bound: { output: 80 }, outputBounded: false });
    expect(unreadBound(request, 0, { longPromptFrom: 10 }).bound.longPrompt).toBe(true);
  });

  it("keeps each model's context window from OpenRouter's list, never the top provider's own limit", () => {
    const listed = (over: Record<string, unknown>) => ({
      id: "maker/m", name: "M", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" }, ...over,
    });
    const parse = (over: Record<string, unknown>) => parseModels({ data: [listed(over)] }, NOW).catalog.models[0]!;
    expect(parse({ context_length: 1_000_000, top_provider: { max_completion_tokens: 8192 } }).contextLength).toBe(1_000_000);
    expect(parse({ top_provider: { max_completion_tokens: 8192 } }).contextLength).toBeUndefined();
    expect(parse({}).contextLength).toBeUndefined();
    expect(CATALOG.models.find((m) => m.id === "anthropic/claude-sonnet-5.5")?.contextLength).toBeGreaterThan(0);
  });

  it("takes the most output at any host: the largest max completion tokens over every host, none when any host lists none", () => {
    const endpoint = (max?: number) => ({ pricing: { prompt: "0.000001", completion: "0.000002" }, service_tier: null, supported_parameters: ["tools"], status: 0, ...(max ? { max_completion_tokens: max } : {}) });
    const hosts = (...maxes: Array<number | undefined>) => parseHosts({ data: { endpoints: maxes.map(endpoint) } });
    expect(hosts(8192, 32_000).map((h) => h.maxOutput)).toEqual([8192, 32_000]);
    expect(maxOutputOver(hosts(8192, 32_000))).toBe(32_000);
    expect(maxOutputOver(hosts(8192, undefined))).toBeUndefined();
    expect(maxOutputOver([])).toBeUndefined();
    expect(maxOutputOver(undefined)).toBeUndefined();
  });

  it("bounds a cut stream whose request set no cap at the most any host can give, else the context window, and flags it when OpenRouter gives neither", async () => {
    const cut = SHAPES.streamedReply.sse.split("\n").filter((l) => !l.includes('"usage"') && !l.includes("[DONE]")).join("\n");
    const streams = fakeFetch({ chat: () => new Response(cut, { headers: { "content-type": "text/event-stream", "x-generation-id": "gen-cut" } }) });
    const catalog = {
      readAt: NOW.toISOString(),
      models: [
        { id: "maker/hosted", name: "Hosted", tools: true, contextLength: 1_000_000 },
        { id: "maker/windowed", name: "Windowed", tools: true, contextLength: 200_000 },
        { id: "maker/unlisted", name: "Unlisted", tools: true },
      ],
    };
    const hostsMax: Record<string, number> = { "maker/hosted": 32_000 };
    const plugin = openrouterPlugin(ENV, memorySecrets(), catalog, streams, async (model) => hostsMax[model]);
    const request = SHAPES.agentStreamRequest.body;
    const ended = async (model: string) => {
      const reply = await plugin.call({ credential: ISSUED_KEY, connection: {}, model, location: "global", request });
      await new Response(reply.stream).text();
      return reply.ended!;
    };
    expect(await ended("maker/hosted")).toMatchObject({ callId: "gen-cut", unread: { why: "the stream was cut before its last chunk", bound: { output: 32_000 }, outputBounded: true } });
    expect(await ended("maker/windowed")).toMatchObject({ unread: { bound: { output: 200_000 }, outputBounded: true } });
    const unbounded = await ended("maker/unlisted");
    expect(unbounded.unread).toMatchObject({ outputBounded: false });
    expect(unbounded.unread!.bound.output).toBeGreaterThan(0);
    expect(unbounded.unread!.bound.output).toBeLessThan(32_000);
  });

  it("reads OpenRouter's generation record: native token counts and the cost, the upstream cost added only through the user's own provider key", () => {
    expect(recordFromBody(SHAPES.generation.body)).toEqual({ promptTokens: 10, completionTokens: 25, cachedTokens: 3, reasoningTokens: 5, costUsd: 0.0015, streamed: true, cancelled: false });
    const byok = structuredClone(SHAPES.generation.body);
    byok.data.is_byok = true;
    expect(recordFromBody(byok)?.costUsd).toBeCloseTo(0.0027, 10);
    expect(recordFromBody({ data: { native_tokens_prompt: 1 } })).toBeUndefined();
  });

  it("asks for a generation's record with the user's key: none on a 404, a refusal otherwise", async () => {
    const fetcher = fakeFetch({ generation: (s) => (s.url.endsWith("id=gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG") ? Response.json(SHAPES.generation.body) : Response.json({ error: { code: 401, message: "User not found." } }, { status: 401 })) });
    expect(await readGeneration(ISSUED_KEY, "gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG", fetcher)).toMatchObject({ costUsd: 0.0015 });
    expect(fetcher.sent.at(-1)!.headers.authorization).toBe(`Bearer ${ISSUED_KEY}`);
    await expect(readGeneration(ISSUED_KEY, "gen-other", fetcher)).rejects.toBeInstanceOf(ProviderRefusal);
    expect(await readGeneration(ISSUED_KEY, "gen-x", fakeFetch())).toBeUndefined();
    const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, fetcher);
    expect(await plugin.readCallRecord!(ISSUED_KEY, "gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG")).toMatchObject({ promptTokens: 10 });
  });

  it("reads the key's all-time figure, the credit drawn for it", () => {
    expect(keyUsageFromBody(SHAPES.currentKey.body)).toMatchObject({ totalUsd: 420.006262049, monthlyUsd: 93.456565498, limitUsd: 500 });
  });

  it("makes a streamed call stream, reads its usage once it ends, and bounds a reply that carried none", async () => {
    const model = CATALOG.models.find((m) => !m.blocked && !m.free && !m.router)!.id;
    const streams = fakeFetch({ chat: () => new Response(SHAPES.streamedReply.sse, { headers: { "content-type": "text/event-stream", "x-generation-id": "gen-abc123" } }) });
    const plugin = openrouterPlugin(ENV, memorySecrets(), CATALOG, streams);
    const reply = await plugin.call({ credential: ISSUED_KEY, connection: {}, model, location: "global", request: SHAPES.agentStreamRequest.body });
    expect(reply).toMatchObject({ status: 200, body: undefined, callId: "gen-abc123", unread: { why: "the stream has not ended" } });
    expect(reply.unread!.bound.input).toBeGreaterThan(0);
    expect(await new Response(reply.stream).text()).toBe(SHAPES.streamedReply.sse);
    expect(await reply.ended).toMatchObject({ callId: "gen-abc123", usage: { input: 94, cacheWrite1h: 100, output: 2, reportedCostUsd: 0.95 } });
    const bare = fakeFetch({ chat: () => Response.json({ id: "gen-bare", choices: [{ message: { content: "OK" } }] }) });
    const unread = await openrouterPlugin(ENV, memorySecrets(), CATALOG, bare).call({ credential: ISSUED_KEY, connection: {}, model, location: "global", request: { messages: [], max_tokens: 9 } });
    expect(unread.usage).toBeUndefined();
    expect(unread.unread).toMatchObject({ why: "the reply carried no usage", bound: { output: 9 } });
    expect(unread.unread!.bound.input).toBeGreaterThan(0);
  });

  it("counts every byte an unstreamed reply with no usage carried, its text, reasoning and tool calls, when no output bound is known", async () => {
    const message = { content: "Héllo", reasoning: "think", tool_calls: [{ function: { name: "lookup", arguments: '{"q":"x"}' } }, null] };
    const bare = fakeFetch({ chat: () => Response.json({ id: "gen-bare", choices: [{ message }] }) });
    const catalog = { readAt: NOW.toISOString(), models: [{ id: "maker/unlisted", name: "Unlisted", tools: true }] };
    const reply = await openrouterPlugin(ENV, memorySecrets(), catalog, bare).call({ credential: ISSUED_KEY, connection: {}, model: "maker/unlisted", location: "global", request: { messages: [] } });
    expect(reply.unread).toMatchObject({ why: "the reply carried no usage", bound: { output: 6 + 5 + 6 + 9 }, outputBounded: false });
  });
});
