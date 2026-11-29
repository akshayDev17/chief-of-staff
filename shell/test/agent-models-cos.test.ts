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
const ask = (body: Record<string, unknown>, p: CosProps = props()) => answerModels(fromContainer(body), p, { db: env.DB, plugins, now: () => NOW });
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
      inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1, longPrompt: false, durationMs: 1, costUsd: 5, costSource: "reported", costedConservatively: {},
    });
    const response = await ask(question);
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ error: { type: "budget_spent" } });
    expect(chatSent()).toHaveLength(0);
  });

  it("refuses what it cannot route, sending nothing", async () => {
    expect((await ask({ ...question, model: "openai/gpt-x" })).status).toBe(400);
    expect((await ask({ ...question, stream: true })).status).toBe(400);
    expect((await ask({ model: "match" })).status).toBe(400);
    const noChoice = await ask({ ...question, model: "score" });
    expect(noChoice.status).toBe(409);
    expect(await noChoice.json()).toMatchObject({ error: { type: "no_model" } });
    const noUser = await ask(question, props({ user: undefined }));
    expect(noUser.status).toBe(403);
    expect(chatSent()).toHaveLength(0);
  });

  it("answers its ping with the run it serves", async () => {
    const response = await answerModels(new Request("http://models.cos/v1/ping"), props(), { db: env.DB, plugins, now: () => NOW });
    expect(await response.json()).toEqual({ name: "models.cos", run: "run-0001" });
  });
});
