// A model the user blocks in their own OpenRouter settings (T119): never
// saved, shown honestly, and a step that needs it fails at once with the
// reason. Through the real OpenRouter plug-in against a stand-in OpenRouter
// (fake-sources.ts), whose account list (/models/user) and Chat Completions
// each test changes as the owner would by changing their settings there.
// Every model is picked from the fixture's list by the app's own rules,
// never named.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerModels } from "../src/agent/cos";
import type { CosProps } from "../src/agent/names";
import { handleTaskModels } from "../src/models/picker-page";
import { modelKey, offeredFor, readTaskRoutes, routeKey, taskById, TASKS, type Offered } from "../src/models/tasks";
import { blockedNoticeHtml } from "../src/objects/reply-control";
import { TASK_MODELS_PATH } from "../src/paths";
import { refreshPrices } from "../src/prices/refresh";
import { readCurrentCatalog } from "../src/prices/store";
import { providerPlugins } from "../src/providers/index";
import { handleProviders } from "../src/providers/page";
import { vaultSecrets } from "../src/providers/secrets";
import { setBudget } from "../src/proxy/budgets";
import { readHasCredit } from "../src/proxy/connections";
import { chatReply, fakeFetch, MODELS, type Sent } from "./fake-sources";
import { documentOf } from "./mini-dom";
import { pageScripts, runScript } from "./script-dom";
import { userFor, VAULT_KEY } from "./test-plugin";

const NOW = new Date("2026-11-29T10:00:00Z");
const ORIGIN = "https://cos.example.com";
const ENV = { APP_ORIGIN: ORIGIN, VAULT_KEY };
const PRIVACY = { label: "OpenRouter privacy settings", href: "https://openrouter.ai/settings/privacy" };

let userId: string;
let fetcher: ReturnType<typeof fakeFetch>;
// What the owner's OpenRouter settings block: left out of /models/user.
let blocked: Set<string>;
// The models whose calls OpenRouter refuses for those settings.
let refusing: Set<string>;
// The models whose calls OpenRouter refuses with a bare 403 (a moderation
// refusal of the request, no setting of the user's), and with a 403 that names a guardrail.
let flagged: Set<string>;
let guarded: Set<string>;
let smallest: [Offered, Offered, Offered];

const plugins = async () => providerPlugins(ENV, vaultSecrets(env.DB, ENV), await readCurrentCatalog(env.DB), fetcher);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// OpenRouter's answer to a model the account's privacy settings leave no provider for.
const DATA_POLICY = "No endpoints found matching your data policy (Free model publication). Configure: https://openrouter.ai/settings/privacy";
// A stand-in OpenRouter whose /models/user never answers: the read ends only
// when its own timeout aborts it.
const hangingUserModels = (inner: ReturnType<typeof fakeFetch>) =>
  Object.assign(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname !== "/api/v1/models/user") return inner(input, init);
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    }) as typeof fetch,
    { sent: inner.sent },
  );
const listReads = () => fetcher.sent.filter((s) => new URL(s.url).pathname === "/api/v1/models/user").length;
const chatSent = () => fetcher.sent.filter((s) => s.url.endsWith("/chat/completions")).map((s) => (s.body as { model: string }).model);

const input = async () => ({ db: env.DB, plugins: await plugins(), userId, viewer: "owner" as const, now: NOW });
// The page as it is first drawn, and its own live request (AKS-179).
const openDrawn = async (query = "") => (await handleTaskModels(new Request(`${ORIGIN}${TASK_MODELS_PATH}${query}`), await input())).text();
const openLive = async () => ((await (await handleTaskModels(new Request(`${ORIGIN}${TASK_MODELS_PATH}`, { headers: { accept: "application/json" } }), await input())).json()) as { main: string }).main;
// An open as a browser with the script makes it: the page, then, where it
// was drawn from the figures last read, its own live request, whose <main>
// the script swaps in.
const open = async () => {
  const drawn = await openDrawn();
  return drawn.includes('<main class="screen" id="screen" data-live>') ? openLive() : drawn;
};
const post = async (verb: string, fields: Array<[string, string]>, inPlace = true) =>
  handleTaskModels(
    new Request(`${ORIGIN}${TASK_MODELS_PATH}/${verb}`, { method: "POST", headers: { origin: ORIGIN, ...(inPlace ? { accept: "application/json" } : {}) }, body: new URLSearchParams(fields) }),
    await input(),
  );
const saved = async () =>
  (await env.DB.prepare("SELECT task, main_model, fallback_model, set_how FROM task_routes WHERE user_id = ? ORDER BY task").bind(userId).all<{ task: string; main_model: string; fallback_model: string | null; set_how: string }>()).results;
const rowOf = (html: string, task: string) => html.match(new RegExp(`<li class="task" id="task-${task}"[\\s\\S]*?</form></li>`))![0];
const listOf = (html: string, task: string) => [...html.match(new RegExp(`<ul role="listbox" id="pl-main-${task}"[^>]*>([\\s\\S]*?)</ul>`))![1]!.matchAll(/data-value="([^"]*)"/g)].map((m) => m[1]);
const notice = (html: string, task: string) => rowOf(html, task).match(/<div class="t-note">([\s\S]*?)<button type="submit" class="btn small nojs"/)![1]!;
const nameOf = (m: Offered) => m.name ?? m.model;
// "A, B and C", as the page lists tasks.
const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]!);

// The container's call for a task, as the image's LiteLLM connector sends it.
const props: CosProps = { run: "run-t119", object: "obj-t119", user: "" };
const ask = async (task = "match") =>
  answerModels(
    new Request("http://models.cos/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: task, messages: [{ role: "user", content: "Which fact?" }] }) }),
    { ...props, user: userId },
    { db: env.DB, plugins, now: () => NOW, waitUntil: () => undefined },
  );

afterEach(() => vi.restoreAllMocks());

beforeEach(async () => {
  blocked = new Set();
  refusing = new Set();
  flagged = new Set();
  guarded = new Set();
  fetcher = fakeFetch({
    userModels: () => json({ data: MODELS.data.filter((m) => !blocked.has(m.id)) }),
    chat: (s: Sent) => {
      const model = (s.body as { model: string }).model;
      if (flagged.has(model)) return json({ error: { code: 403, message: "Your input was flagged by moderation" } }, 403);
      if (guarded.has(model)) return json({ error: { code: 403, message: "This request is blocked by a guardrail in your workspace" } }, 403);
      return refusing.has(model) ? json({ error: { code: 404, message: DATA_POLICY } }, 404) : chatReply({ model, id: `gen-${model}` });
    },
  });
  await refreshPrices({ db: env.DB, fetcher, now: new Date("2026-11-29T06:00:00Z") });
  userId = (await userFor("owner-sub")).id;
  // Connect OpenRouter as a user does: the consent page, then back.
  const handle = async (request: Request) =>
    handleProviders(request, { db: env.DB, plugins: await plugins(), readPlugins: plugins, secrets: vaultSecrets(env.DB, ENV), userId, viewer: "owner", appOrigin: ORIGIN, now: NOW, fetcher });
  const base = `${ORIGIN}/chief-of-staff/models/setup/providers`;
  const auth = new URL((await handle(new Request(`${base}/openrouter/connect`, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams() }))).headers.get("location")!);
  await handle(new Request(`${base}/openrouter/consented?code=code-1&state=${auth.searchParams.get("state")}`));
  await setBudget(env.DB, userId, "openrouter", 5, "typed", NOW);
  const { offered } = await readTaskRoutes(env.DB, await plugins(), userId);
  smallest = offeredFor(taskById("match")!, offered).filter((m) => !m.free && !m.router) as [Offered, Offered, Offered];
  expect(smallest.length).toBeGreaterThanOrEqual(3);
  fetcher.sent.length = 0;
});

describe("Model for each task, opened", () => {
  it("reads the account's allowed models once per open, and lists only what they allow now", async () => {
    const before = await open();
    expect(listReads()).toBe(1);
    expect(listOf(before, "match")).toContain(modelKey(smallest[0]));
    // The owner blocks the cheapest Smallest model on OpenRouter: the next visit lists it no more.
    blocked.add(smallest[0].model);
    const after = await open();
    expect(listReads()).toBe(2);
    expect(listOf(after, "match")).not.toContain(modelKey(smallest[0]));
    expect(listOf(after, "match")).toContain(modelKey(smallest[1]));
    // Reading the lists is all it does: no model call.
    expect(chatSent()).toEqual([]);
  });

  it("is drawn at once from the figures last read, and makes its one live read by its own request (AKS-179)", async () => {
    // A key whose credit figure was never read (as a Connect with another
    // key leaves it): the open is drawn at once all the same, reading
    // nothing, and its own request makes both reads.
    await env.DB.prepare("UPDATE provider_connections SET has_credit = NULL WHERE user_id = ?").bind(userId).run();
    const keyReads = () => fetcher.sent.filter((s) => new URL(s.url).pathname === "/api/v1/key").length;
    const first = await openDrawn();
    expect(listReads()).toBe(0);
    expect(keyReads()).toBe(0);
    expect(first).toContain('<main class="screen" id="screen" data-live>');
    expect(first).toContain("Checking your OpenRouter account. A row it changes updates here.");
    await openLive();
    expect(listReads()).toBe(1);
    expect(keyReads()).toBe(1);
    expect(await readHasCredit(env.DB, userId, "openrouter")).toBe(true);
    // Blocked on OpenRouter since: the page itself waits for nothing and
    // reads nothing, drawn from the list last read, which still has it.
    blocked.add(smallest[0].model);
    const drawn = await openDrawn();
    expect(listReads()).toBe(1);
    expect(drawn).toContain('<main class="screen" id="screen" data-live>');
    expect(drawn).toContain("Checking your OpenRouter account. A row it changes updates here.");
    expect(listOf(drawn, "match")).toContain(modelKey(smallest[0]));
    // Its own request reads the list, once, and its <main> lists the model no more.
    const live = await openLive();
    expect(listReads()).toBe(2);
    expect(live).not.toContain("Checking your OpenRouter account");
    expect(listOf(live, "match")).not.toContain(modelKey(smallest[0]));
    expect(listOf(live, "match")).toContain(modelKey(smallest[1]));
    // Without the script, the page goes on to ?live=1, which reads first.
    expect(drawn).toContain(`<noscript><meta http-equiv="refresh" content="0; url=${TASK_MODELS_PATH}?live=1"></noscript>`);
    const plain = await openDrawn("?live=1");
    expect(listReads()).toBe(3);
    expect(plain).toContain('<main class="screen" id="screen">');
    expect(listOf(plain, "match")).not.toContain(modelKey(smallest[0]));
    // A message in the address is carried on to the address that reads.
    expect(await openDrawn("?saved=match")).toContain(`url=${TASK_MODELS_PATH}?saved=match&amp;live=1`);
    expect(chatSent()).toEqual([]);
  });

  it("makes one account read by its own request when that read fails with the credit figure never read", async () => {
    await env.DB.prepare("UPDATE provider_connections SET has_credit = NULL WHERE user_id = ?").bind(userId).run();
    fetcher = fakeFetch({ currentKey: () => json({ error: { code: 503, message: "down" } }, 503) });
    const keyReads = () => fetcher.sent.filter((s) => new URL(s.url).pathname === "/api/v1/key").length;
    await openLive();
    expect(keyReads()).toBe(1);
    expect(await readHasCredit(env.DB, userId, "openrouter")).toBeUndefined();
  });

  // The page as a browser with its script has it: drawn from the list last
  // read, its own request answered by the app once `hold` is let go.
  const inBrowser = async (hold: Promise<void> = Promise.resolve()) => {
    const html = await openDrawn();
    const doc = documentOf(html);
    const sent: string[] = [];
    runScript(pageScripts(html), doc, `${ORIGIN}${TASK_MODELS_PATH}`, sent, {
      window: { addEventListener: () => {} },
      fetch: async (url, init) => {
        await hold;
        return handleTaskModels(new Request(new URL(url, ORIGIN), { headers: init?.headers }), await input());
      },
    });
    const listed = (model: Offered) => doc.querySelector(`#pl-main-match li[data-value="${modelKey(model)}"]`) !== null;
    return { doc, sent, listed };
  };
  const settled = () => new Promise((r) => setTimeout(r, 50));

  it("shows a model blocked on OpenRouter since as blocked once the page's own live read lands, in the browser (AKS-179)", async () => {
    await openLive();
    blocked.add(smallest[0].model);
    const { doc, sent, listed } = await inBrowser();
    expect(listed(smallest[0])).toBe(true);
    await settled();
    expect(sent).toEqual([`fetch ${TASK_MODELS_PATH}`]);
    expect(listed(smallest[0])).toBe(false);
    expect(listed(smallest[1])).toBe(true);
    expect(doc.getElementById("screen")!.hasAttribute("data-live")).toBe(false);
    expect(doc.querySelector("[data-live-note]")).toBeNull();
    expect(chatSent()).toEqual([]);
  });

  it("holds the live answer while a row is changed and puts it in once the change is undone (AKS-179)", async () => {
    await openLive();
    blocked.add(smallest[0].model);
    let release: () => void = () => {};
    const { doc, sent, listed } = await inBrowser(new Promise<void>((r) => { release = r; }));
    // The user changes Matching questions' main model while the read is out.
    doc.fire("click", doc.getElementById("pb-main-match")!);
    doc.fire("click", doc.querySelector(`#pl-main-match li[data-value="${modelKey(smallest[2])}"]`)!);
    const row = doc.getElementById("task-match")!;
    expect(row.hasAttribute("data-dirty")).toBe(true);
    release();
    await settled();
    expect(sent).toEqual([`fetch ${TASK_MODELS_PATH}`]);
    // The answer is in, but waits: the row is as the user left it.
    expect(listed(smallest[0])).toBe(true);
    expect(doc.getElementById("main-match")!.value).toBe(modelKey(smallest[2]));
    expect(doc.getElementById("task-match")!.hasAttribute("data-dirty")).toBe(true);
    // Undo ends the change; the answer goes in and the page is clean.
    doc.fire("click", doc.querySelector("#savebar [data-undo]")!);
    expect(listed(smallest[0])).toBe(false);
    expect(listed(smallest[1])).toBe(true);
    expect(doc.querySelectorAll(".task[data-dirty]")).toHaveLength(0);
    expect(sent).toEqual([`fetch ${TASK_MODELS_PATH}`]);
  });

  it("keeps the list it last read when OpenRouter does not answer, and still renders", async () => {
    await open();
    fetcher = fakeFetch({ userModels: () => json({ error: { code: 503, message: "busy" } }, 503) });
    const html = await open();
    expect(listOf(html, "match")).toContain(modelKey(smallest[0]));
  });
});

describe("Save", () => {
  it("reads the allowed models right then and refuses a model they block, saying which and why, with the settings link", async () => {
    await open();
    // Blocked on OpenRouter after the page opened: the page still offers it.
    blocked.add(smallest[1].model);
    const reads = listReads();
    const res = await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", modelKey(smallest[1])]]);
    expect(listReads()).toBe(reads + 1);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      problem: `Matching questions: ${nameOf(smallest[1])} is blocked by your OpenRouter settings, so nothing was saved. Choose another, or allow it there.`,
      link: PRIVACY,
    });
    expect(await saved()).toEqual([]);
    // Without the script: the same words and link after the redirect.
    const plain = await post("change", [["task", "match"], ["main.match", modelKey(smallest[1])], ["fallback.match", ""]], false);
    const back = await (await handleTaskModels(new Request(plain.headers.get("location")!), await input())).text();
    expect(back).toContain(`Matching questions: ${nameOf(smallest[1])} is blocked by your OpenRouter settings, so nothing was saved.`);
    expect(back).toContain(`<a class="ext" href="${PRIVACY.href}" target="_blank" rel="noopener noreferrer">${PRIVACY.label}</a>`);
    expect(await saved()).toEqual([]);
    // Allowed again: the same Save goes through.
    blocked.clear();
    expect((await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", modelKey(smallest[1])]])).status).toBe(200);
    expect(await saved()).toEqual([{ task: "match", main_model: smallest[0].model, fallback_model: smallest[1].model, set_how: "changed" }]);
  });

  it("never keeps a saved model the settings now block, even in the role the user did not change", async () => {
    await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", ""]]);
    blocked.add(smallest[0].model);
    const res = await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", modelKey(smallest[1])]]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { problem: string }).problem).toContain(`${nameOf(smallest[0])} is blocked by your OpenRouter settings`);
    expect(await saved()).toEqual([{ task: "match", main_model: smallest[0].model, fallback_model: null, set_how: "changed" }]);
  });

  it("saves nothing when the allowed models cannot be read just then", async () => {
    fetcher = fakeFetch({ userModels: () => json({ error: { code: 503, message: "busy" } }, 503) });
    const res = await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", ""]]);
    expect([res.status, await res.json()]).toEqual([503, { problem: "Couldn't check OpenRouter just now; nothing was saved", retry: true }]);
    expect(await saved()).toEqual([]);
  });

  it("treats an allowed list that never answers as unread: nothing is saved, with the same Try again refusal", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    fetcher = hangingUserModels(fetcher);
    const res = await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", ""]]);
    expect(timeout).toHaveBeenCalledWith(5_000);
    expect([res.status, await res.json()]).toEqual([503, { problem: "Couldn't check OpenRouter just now; nothing was saved", retry: true }]);
    expect(await saved()).toEqual([]);
  });

  it("without scripts, answers 503 with the same words and a form that posts the same request again", async () => {
    const fields: Array<[string, string]> = [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", modelKey(smallest[1])]];
    const down = fakeFetch({ userModels: () => json({ error: { code: 503, message: "busy" } }, 503) });
    fetcher = down;
    const res = await post("change", fields, false);
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("Couldn&#39;t check OpenRouter just now; nothing was saved");
    const form = html.match(/<form method="post" action="([^"]*)" class="retry">([\s\S]*?)<button type="submit" class="btn small">Try again<\/button><\/form>/)!;
    expect(form[1]).toBe(`${TASK_MODELS_PATH}/change`);
    const again = [...form[2]!.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((m): [string, string] => [m[1]!, m[2]!.replaceAll("&#124;", "|")]);
    expect(again).toEqual(fields);
    expect(await saved()).toEqual([]);
    // OpenRouter answers again: the form's post saves what was asked.
    fetcher = fakeFetch({ userModels: () => json({ data: MODELS.data }) });
    expect((await post("change", again, false)).status).toBe(303);
    expect(await saved()).toEqual([{ task: "match", main_model: smallest[0].model, fallback_model: smallest[1].model, set_how: "changed" }]);
  });
});

describe("Accept all", () => {
  const proposedOn = (html: string) => [...html.matchAll(/<input type="hidden" name="(proposed\.[^"]+)" value="([^"]*)">/g)].map((m): [string, string] => [m[1]!, m[2]!.replaceAll("&#124;", "|")]);

  it("saves the proposals its rows showed, refuses only the ones now blocked, and never saves another in their place", async () => {
    const html = await open();
    const shown = proposedOn(html);
    expect(shown.map(([k]) => k)).toContain("proposed.match");
    const { routes } = await readTaskRoutes(env.DB, await plugins(), userId);
    const proposal = (task: string) => routes.find((r) => r.task.id === task)!.proposal!;
    expect(shown).toContainEqual(["proposed.match", routeKey(proposal("match"))]);
    // The owner blocks the Smallest proposals' main model after the page opened.
    const gone = proposal("match").main;
    blocked.add(gone.model);
    const res = await post("accept", shown, true);
    expect(res.status).toBe(200);
    const main = ((await res.json()) as { main: string }).main;
    const smallTasks = TASKS.filter((t) => t.tier === "Smallest");
    const otherTasks = TASKS.filter((t) => t.tier !== "Smallest" && routes.find((r) => r.task.id === t.id)!.proposal);
    // Not one Smallest task is saved, neither as shown nor with another model.
    expect((await saved()).map((r) => r.task).sort()).toEqual(otherTasks.map((t) => t.id).sort());
    for (const r of await saved()) expect([r.main_model, r.fallback_model]).toEqual([proposal(r.task).main.model, proposal(r.task).fallback?.model ?? null]);
    expect(main).toContain(`Not saved: ${nameOf(gone)} is blocked by your OpenRouter settings (${and(smallTasks.map((t) => t.label))}). Their rows show what they have now.`);
    expect(main).toContain(`<a class="ext" href="${PRIVACY.href}" target="_blank" rel="noopener noreferrer">${PRIVACY.label}</a>`);
    // Their rows propose an allowed model now, still waiting for the tap.
    expect(listOf(main, "match")).not.toContain(modelKey(gone));
    expect(rowOf(main, "match")).toContain('<span class="pill">Proposed</span>');
  });

  it("says which proposals it did not save when the block leaves their strength no Ready model at all", async () => {
    const shown = proposedOn(await open());
    const { routes } = await readTaskRoutes(env.DB, await plugins(), userId);
    const middle = routes.filter((r) => r.task.tier === "Middle" && r.proposal);
    expect(middle.length).toBeGreaterThan(0);
    const gone = middle[0]!.proposal!.main;
    // The fixture's only Middle model: blocked, the Middle tasks have no proposal now.
    blocked.add(gone.model);
    const res = await post("accept", shown, false);
    const back = await (await handleTaskModels(new Request(res.headers.get("location")!), await input())).text();
    expect(back).toContain(`Not saved: ${nameOf(gone)} is blocked by your OpenRouter settings (${and(middle.map((r) => r.task.label))}).`);
    expect((await saved()).map((r) => r.task).sort()).toEqual(TASKS.filter((t) => t.tier === "Smallest").map((t) => t.id).sort());
  });

  it("saves nothing when a row the user changed names a blocked model", async () => {
    const shown = proposedOn(await open());
    blocked.add(smallest[2].model);
    const res = await post("accept", [["task", "match"], ["main.match", modelKey(smallest[2])], ["fallback.match", ""], ...shown]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ link: PRIVACY });
    expect(await saved()).toEqual([]);
  });
});

describe("a task's call refused for the user's settings", () => {
  beforeEach(async () => {
    await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", modelKey(smallest[1])]]);
    fetcher.sent.length = 0;
  });

  it("main refused: the fallback answers, the allowed list is read again once, and the row says the model is blocked · Choose another", async () => {
    refusing.add(smallest[0].model);
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: `gen-${smallest[1].model}` });
    expect(chatSent()).toEqual([smallest[0].model, smallest[1].model]);
    expect(listReads()).toBe(1);
    // The choice is the user's: still saved as it was.
    expect(await saved()).toEqual([{ task: "match", main_model: smallest[0].model, fallback_model: smallest[1].model, set_how: "changed" }]);
    const html = await open();
    // The saved model reads Blocked in its dropdown, and the row says why.
    expect(rowOf(html, "match")).toContain(`<span class="ov-id">${smallest[0].model}</span><span class="pill bad">Blocked</span>`);
    expect(notice(html, "match")).toBe(
      `<p class="t-says"><span data-about="main">${nameOf(smallest[0])} is blocked by your OpenRouter settings. Runs on its fallback for now.</span></p><span class="t-act" data-about="main"><a class="btn small" href="#main-match" data-open="main-match">Choose another</a> <a class="ext t-set" href="${PRIVACY.href}" target="_blank" rel="noopener noreferrer">${PRIVACY.label}</a></span>`,
    );
    // Its next call that answers takes the notice back.
    refusing.clear();
    expect((await ask()).status).toBe(200);
    expect(rowOf(await open(), "match")).not.toContain("blocked by your OpenRouter settings");
  });

  it("an allowed list that never answers on the re-read leaves the list as it was and still returns the fallback's answer", async () => {
    refusing.add(smallest[0].model);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    fetcher = hangingUserModels(fetcher);
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: `gen-${smallest[1].model}` });
    expect(await saved()).toEqual([{ task: "match", main_model: smallest[0].model, fallback_model: smallest[1].model, set_how: "changed" }]);
  });

  it("says the same once the re-read list leaves the main model out", async () => {
    refusing.add(smallest[0].model);
    blocked.add(smallest[0].model);
    expect((await ask()).status).toBe(200);
    expect(listReads()).toBe(1);
    const { routes } = await readTaskRoutes(env.DB, await plugins(), userId);
    expect(routes[0]).toMatchObject({ stopped: { main: { model: smallest[0].model }, why: "left_out" } });
    expect(notice(await open(), "match")).toContain(`${nameOf(smallest[0])} is blocked by your OpenRouter settings. Runs on its fallback for now.`);
  });

  it("both refused: the step fails at once with the reason, with no retry and no other model, and the row says so", async () => {
    // Blocked on OpenRouter since the list was last read: refused, and left out of the list read again.
    refusing.add(smallest[0].model).add(smallest[1].model);
    blocked.add(smallest[0].model).add(smallest[1].model);
    const res = await ask();
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { type: string; message: string } };
    expect(body.error).toMatchObject({
      type: "models_blocked",
      message: `models_blocked: Both models for Matching questions are blocked by your OpenRouter settings. Choose another model for it on Models › Setup › Model for each task (${TASK_MODELS_PATH}).`,
    });
    // The main model, then its fallback: nothing else is tried, nothing tried twice.
    expect(chatSent()).toEqual([smallest[0].model, smallest[1].model]);
    expect(listReads()).toBe(1);
    expect(await saved()).toEqual([{ task: "match", main_model: smallest[0].model, fallback_model: smallest[1].model, set_how: "changed" }]);
    const html = await open();
    expect(notice(html, "match")).toContain("Both models for Matching questions are blocked by your OpenRouter settings.");
    expect(notice(html, "match")).toMatch(/<a class="btn small( primary)?" href="#main-match" data-open="main-match">Choose another<\/a>/);
    expect(rowOf(html, "match")).toContain("data-blocked");
    // The run page's notice, from the step's words as the image reports them.
    expect(blockedNoticeHtml(`model_refused: ${body.error.message}`)).toBe(
      `Both models for Matching questions are blocked by your OpenRouter settings. <a href="${TASK_MODELS_PATH}#task-match">Choose another</a>`,
    );
    // Allowed again on OpenRouter: the next visit reads the list, and the row clears with no click.
    refusing.clear();
    blocked.clear();
    expect(rowOf(await open(), "match")).not.toContain("blocked by your OpenRouter settings");
    expect((await ask()).status).toBe(200);
    expect(chatSent().at(-1)).toBe(smallest[0].model);
  });

  it("a bare 403 on both models (moderation) is not the settings: no models_blocked, no re-read, no notice", async () => {
    flagged.add(smallest[0].model).add(smallest[1].model);
    const res = await ask();
    expect(chatSent()).toEqual([smallest[0].model, smallest[1].model]);
    expect(((await res.json()) as { error: { type: string } }).error.type).not.toBe("models_blocked");
    expect(listReads()).toBe(0);
    const html = await open();
    expect(rowOf(html, "match")).not.toContain("blocked by your OpenRouter settings");
    expect(rowOf(html, "match")).not.toContain("data-blocked");
    expect(await saved()).toEqual([{ task: "match", main_model: smallest[0].model, fallback_model: smallest[1].model, set_how: "changed" }]);
  });

  it("a 403 that names a guardrail on both models is the settings: the step fails at once as blocked", async () => {
    guarded.add(smallest[0].model).add(smallest[1].model);
    const res = await ask();
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("models_blocked");
    expect(chatSent()).toEqual([smallest[0].model, smallest[1].model]);
  });

  it("both left out of the allowed list: refused at once as models_blocked, the same as both refused, with no call", async () => {
    blocked.add(smallest[0].model).add(smallest[1].model);
    await open();
    fetcher.sent.length = 0;
    const res = await ask();
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: unknown }).error).toEqual({
      type: "models_blocked",
      code: 403,
      message: `models_blocked: Both models for Matching questions are blocked by your OpenRouter settings. Choose another model for it on Models › Setup › Model for each task (${TASK_MODELS_PATH}).`,
    });
    expect(chatSent()).toEqual([]);
  });
});

// The owner, 2026-11-29: the app never changes a user's model choice by itself.
describe("a task's saved models", () => {
  it("are changed by no visit, call, Try it or help request, even once both are blocked and others are proposed", async () => {
    // One task the user chose, one accepted from its proposal.
    await post("change", [["task", "match"], ["main.match", modelKey(smallest[0])], ["fallback.match", modelKey(smallest[1])]]);
    const shown = (await open()).match(/<input type="hidden" name="proposed\.extract" value="([^"]*)">/)![1]!.replaceAll("&#124;", "|");
    await post("accept", [["proposed.extract", shown]]);
    const before = (await env.DB.prepare("SELECT * FROM task_routes WHERE user_id = ? ORDER BY task").bind(userId).all()).results;
    expect(before.map((r) => r.task)).toEqual(["extract", "match"]);
    // The owner blocks both of match's models, which extract's proposal uses too.
    blocked.add(smallest[0].model).add(smallest[1].model);
    refusing.add(smallest[0].model).add(smallest[1].model);
    await open();
    await ask("match");
    await ask("extract");
    await post("try", [["task", "match"]]);
    await post("try", [["task", "extract"]]);
    await handleTaskModels(
      new Request(`${ORIGIN}${TASK_MODELS_PATH}/help`, { method: "POST", headers: { origin: ORIGIN, accept: "application/json" }, body: new URLSearchParams([["task", "match"], ["main.match", modelKey(smallest[2])], ["fallback.match", ""]]) }),
      { ...(await input()), viewer: "friend" },
    );
    await handleProviders(new Request(`${ORIGIN}/chief-of-staff/models/setup/providers`), {
      db: env.DB, plugins: await plugins(), readPlugins: plugins, secrets: vaultSecrets(env.DB, ENV), userId, viewer: "owner", appOrigin: ORIGIN, now: NOW, fetcher,
    });
    await open();
    // Proposals moved on to allowed models; the saved choices did not.
    const { routes } = await readTaskRoutes(env.DB, await plugins(), userId);
    expect(routes.find((r) => r.task.id === "extract")!.proposal?.main.model).not.toBe(smallest[0].model);
    expect((await env.DB.prepare("SELECT * FROM task_routes WHERE user_id = ? ORDER BY task").bind(userId).all()).results).toEqual(before);
  });
});
