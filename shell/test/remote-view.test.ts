// The remote view's routes (src/objects/remote-view.ts) and the run page's
// way into them (reply-control.ts), through the Worker with Access: the
// browser check starts a run with Chrome; a browser run's page offers the
// remote view while its step runs; a link opens once, for its own user only,
// and a used one offers a new link; Done answers the record holding the
// container; the socket forwards only for the run's own user.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BROWSER_START_TEXT, PROOF_TYPES } from "../src/objects/reply-control";
import { mintViewLink } from "../src/objects/view";
import { ENV, generateKey, serveCerts, signToken, type TestKey } from "./access-fixture";
import { addUser } from "./objects-fixture";
import { acceptsLater, runWith, stepRunning, TAG, viewOpen, type Agent } from "./run-fixture";
import { userFor } from "./test-plugin";

const RUNS = "https://shell.test/chief-of-staff/admin/runs";
const VIEW = `${RUNS}/view`;
let key: TestKey;
let userId: string;

beforeAll(async () => {
  key = await generateKey("kid-remote-view");
});
beforeEach(async () => {
  userId = (await userFor("test-sub")).id;
});
afterEach(() => vi.restoreAllMocks());

const send = async (url: string, init: RequestInit = {}): Promise<Response> => {
  serveCerts(() => [key]);
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await signToken(key));
  return worker.fetch(new Request(url, { ...init, headers, redirect: "manual" }), { ...env, ...ENV });
};
const form = (url: string, fields: Record<string, string>) =>
  send(url, { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://shell.test" } });

const accepts: Agent = (body, _run, path) => (path === "/v1/run" ? { seam: 2, outcome: "accepted", step: body.step } : {});

// A browser run of the signed-in user, its first step in its (stand-in)
// container, which answers the view's socket: accepted by its image, or,
// with an `agent` that holds its answer, still being started.
async function browserRun(owner = userId, agent?: Agent) {
  const runId = crypto.randomUUID();
  const views: Request[] = [];
  const { stub } = await runWith(agent ?? accepts, { browser: true }, { userId: owner, runId, container: { seam: 2, view: (r) => (views.push(r), new Response("view", { status: 200 })) } });
  const uuid = vi.spyOn(crypto, "randomUUID").mockReturnValue(runId as ReturnType<typeof crypto.randomUUID>);
  await env.CHIEF.getByName(owner).startRun({ userId: owner, type: PROOF_TYPES.browser, imageTag: TAG, text: BROWSER_START_TEXT, browser: true });
  uuid.mockRestore();
  await stepRunning(stub);
  if (!agent) await viewOpen(stub);
  return { runId, stub, views };
}

const linkFor = async (runId: string): Promise<string> => {
  const minted = await form(RUNS, { action: "view-link", run: runId });
  expect(minted.status).toBe(303);
  return minted.headers.get("location")!;
};

describe("the browser check", () => {
  it("is offered on Admin · Runs, and starts a run with Chrome", async () => {
    const html = await (await send(RUNS)).text();
    expect(html).toContain("<legend>Browser check</legend>");
    expect(html).toContain("A standard-1 container (1/2 vCPU, 4 GiB)");
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES (?, ?, 2, 'prompts-v1', 'abc', '2026-11-29T00:00:00Z')").bind(TAG, `sha256:${TAG}`),
      env.DB.prepare("INSERT INTO agent_image_releases (tag, kind, at, by) VALUES (?, 'release', '2026-11-29T00:00:00Z', 'https://github.com/o/r/actions/runs/1')").bind(TAG),
    ]);
    const started = await form(RUNS, { action: "start", kind: "browser" });
    expect(started.status).toBe(303);
    const runId = new URL(started.headers.get("location")!).searchParams.get("run")!;
    const [listing] = await env.CHIEF.getByName(userId).runs(userId);
    expect(listing).toMatchObject({ runId, type: "browser_check" });
    expect(await env.RUN.getByName(`${userId}/${runId}`).record()).toMatchObject({ browser: true, type: "browser_check" });
  });
});

describe("a browser run's page", () => {
  it("offers the remote view while its step runs, with the versions it met and where its locale comes from", async () => {
    const { runId } = await browserRun();
    const html = await (await send(`${RUNS}?run=${runId}`)).text();
    expect(html).toContain("Open the remote view");
    expect(html).toContain("Its browser starts when you open the remote view.");
    expect(html).toContain("seam 2 · ADK 2.15.0 · Chrome 159.0.8154.6");
    expect(html).toContain("It drives Chrome at standard-1, with your locale and time zone, taken from your browser when you first open the remote view.");
  });

  it("shows the remote view's action disabled under Browser starting… until the image has accepted the step, with no link made or spent meanwhile", async () => {
    const image = acceptsLater();
    const { runId, stub } = await browserRun(userId, image.agent);
    try {
      const starting = await (await send(`${RUNS}?run=${runId}`)).text();
      expect(starting).toContain("<p>Browser starting…</p>");
      expect(starting).toContain('<button type="submit" class="btn" disabled>Open the remote view</button>');
      // The page's own refresh is what turns the action live.
      expect(starting).toContain('<meta http-equiv="refresh" content="5">');
      const minted = await form(RUNS, { action: "view-link", run: runId });
      expect(minted.status).toBe(303);
      expect(minted.headers.get("location")).toBe(`${RUNS}?run=${runId}`);
      // A link from before this step: refused with the same line, and not used.
      const link = `${VIEW}?run=${runId}&t=${await runInDurableObject(stub, (_, state) => mintViewLink(state.storage.sql, new Date()))}`;
      const early = await send(link);
      expect(early.status).toBe(409);
      const refused = await early.text();
      expect(refused).toContain('<div class="banner ok" role="status">Browser starting…</div>');
      expect(refused).not.toContain('name="action" value="view-link"');
      image.accept();
      await viewOpen(stub);
      const live = await (await send(`${RUNS}?run=${runId}`)).text();
      expect(live).toContain('<button type="submit" class="btn">Open the remote view</button>');
      expect(live).not.toContain("Browser starting…");
      expect((await send(link)).status).toBe(200);
    } finally {
      image.accept();
    }
  });

  it("sends a run with no browser open back to its page, which says so", async () => {
    const runId = crypto.randomUUID();
    await runWith(accepts, {}, { userId, runId, container: { seam: 2 } });
    const uuid = vi.spyOn(crypto, "randomUUID").mockReturnValue(runId as ReturnType<typeof crypto.randomUUID>);
    await env.CHIEF.getByName(userId).startRun({ userId, type: PROOF_TYPES.ask, imageTag: TAG });
    uuid.mockRestore();
    const back = await linkFor(runId);
    expect(back).toContain(`?run=${runId}&said=no-browser`);
    expect(await (await send(back)).text()).toContain("This run has no browser open now, so there is nothing to show.");
  });
});

describe("a remote view link", () => {
  it("opens the view once, and a second time offers a new link instead", async () => {
    const { runId } = await browserRun();
    const link = await linkFor(runId);
    expect(link).toMatch(new RegExp(`/chief-of-staff/admin/runs/view\\?run=${runId}&t=[A-Za-z0-9_-]{43}$`));
    const page = await send(link);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain("<title>Remote view · Chief of staff</title>");
    expect(html).toMatch(/"key":"[A-Za-z0-9_-]{43}"/);
    expect(html).toContain('id="keyboard"');
    expect(html).toContain('id="done"');
    const again = await send(link);
    expect(again.status).toBe(410);
    const refused = await again.text();
    expect(refused).toContain("This link was used already: each link opens once.");
    expect(refused).toContain('name="action" value="view-link"');
  });

  it("opens nothing for another user's run", async () => {
    const other = await addUser();
    const { runId } = await browserRun(other);
    expect((await send(`${VIEW}?run=${runId}&t=${"x".repeat(43)}`)).status).toBe(404);
    expect((await send(`${VIEW}/socket?run=${runId}&k=${"x".repeat(43)}`, { headers: { upgrade: "websocket" } })).status).toBe(404);
  });

  it("forwards its page's socket to the run's container, once", async () => {
    const { runId, views } = await browserRun();
    const html = await (await send(await linkFor(runId))).text();
    const viewKey = /"key":"([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
    const socket = `${VIEW}/socket?run=${runId}&k=${viewKey}&locale=en-IN&tz=Asia%2FKolkata`;
    expect(await (await send(socket, { headers: { upgrade: "websocket" } })).text()).toBe("view");
    expect(views).toHaveLength(1);
    expect((await send(socket, { headers: { upgrade: "websocket" } })).status).toBe(403);
  });
});

describe("Done in the remote view", () => {
  it("answers the record holding the container, and then has nothing left to answer", async () => {
    const { runId, stub } = await browserRun();
    await stub.sessions(new Request("http://sessions.cos/v1/waits", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ callId: "browser-check-1", invocationId: "e-1", name: "ask_owner", args: { question: "Use the page in the remote view, then press Done." }, hold: true }) }));
    const page = await (await send(`${RUNS}?run=${runId}`)).text();
    expect(page).toContain("It waits for you: “Use the page in the remote view, then press Done.”");
    expect(page).not.toContain("Your answer to");
    const done = await form(`${VIEW}/done`, { run: runId });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ done: true });
    expect((await stub.waits())[0]).toMatchObject({ state: "answered", result: { status: "answered", answer: "done" } });
    const again = await form(`${VIEW}/done`, { run: runId });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "Nothing in this run is waiting for Done now." });
  });
});

