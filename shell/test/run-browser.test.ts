// T27 in the `Run` object, through its real alarm and sessions.cos, with a
// stand-in for Cloudflare's container API that speaks seam 2: a step the
// image accepts at once runs on in its container past the alarm call that
// started it, held open, until its reply comes over sessions.cos; each step
// records the versions it met; a run with Chrome starts at standard-1, its
// meter row naming its size and site; a first sitting waits for the user's
// locale and time zone, kept from their first remote view; the remote view's
// links open once, within minutes, for their user only.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { LONGEST_STEP_SECONDS, SETTINGS_HOLD_SECONDS } from "../src/objects/steps";
import { mintViewLink, openViewLink, VIEW_KEY_SECONDS, VIEW_LINK_SECONDS } from "../src/objects/view";
import { VIEW_SOCKET_PATH, type Run } from "../src/objects/run";
import { CHROME } from "./fake-container";
import { addUser, refusal } from "./objects-fixture";
import { acceptsLater, failed, finished, holdIn, openWaitIn, parked, replyIn, runWith, settingsIn, stepRunning, TAG, USER, viewOpen, type Agent } from "./run-fixture";

beforeEach(async () => {
  await addUser(USER);
});

// A seam 2 image: accepts every step at once, naming it, and records each.
function acceptsAll() {
  const sent: Array<{ step: number; body: Record<string, unknown> }> = [];
  const agent: Agent = (body, _run, path) => {
    if (path !== "/v1/run") return {};
    sent.push({ step: body.step as number, body });
    return { seam: 2, outcome: "accepted", step: body.step };
  };
  return { agent, sent };
}

const reply = (fields: Record<string, unknown>) => ({ seam: 2, image: TAG, prompts: "prompts-v1", text: null, waiting: null, error: null, ...fields });

// Runs `fn` inside the Run object, with the instance.
const inRun = <T>(stub: DurableObjectStub<Run>, fn: (run: Run, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub, fn);

async function startedSeam2(start: Parameters<typeof runWith>[1] = {}) {
  const image = acceptsAll();
  const ran = await runWith(image.agent, start, { container: { seam: 2 } });
  await ran.begin();
  // The alarm has returned: the step is open, in its running container.
  const steps = await stepRunning(ran.stub);
  return { ...ran, image, steps };
}

const containerRows = async (runId: string) =>
  (await env.DB.prepare("SELECT size, site, ended_at FROM container_runs WHERE run_id = ? ORDER BY id").bind(runId).all<{ size: string; site: string; ended_at: string | null }>()).results;

describe("a seam 2 step", () => {
  it("is accepted at once and runs on in its container after the alarm call that started it returns", async () => {
    const { stub, fake, image, runId } = await startedSeam2();
    const [step] = await stub.steps();
    expect(step).toMatchObject({ kind: "start", endedAt: null, outcome: null, seam: 2, adk: "2.15.0", chrome: CHROME, size: "basic" });
    expect(image.sent).toEqual([{ step: 1, body: expect.objectContaining({ seam: 2, step: 1, start: { text: "Which fact?" } }) }]);
    expect(fake.isRunning()).toBe(true);
    expect((await stub.record())!.state).toBe("running");
    // Held open while it runs.
    expect((await inRun(stub, (run) => holdIn(run, 1, 0))).body).toEqual({ open: true });
    // No second step is taken beside it, whatever the alarm is woken for.
    await runDurableObjectAlarm(stub);
    expect(image.sent).toHaveLength(1);
    expect((await containerRows(runId))[0]).toMatchObject({ ended_at: null });
  });

  it("ends with its reply over sessions.cos; the alarm then stops its container and closes its meter row", async () => {
    const { stub, fake, runId } = await startedSeam2();
    const sent = await inRun(stub, (run) => replyIn(run, 1, reply({ outcome: "finished", text: "Used SQL daily for 4 years" })));
    expect(sent).toEqual({ status: 200, body: { recorded: true } });
    const { record, steps } = await finished(stub);
    expect(record.state).toBe("finished");
    expect(steps[0]).toMatchObject({ outcome: "finished", detail: "Used SQL daily for 4 years", prompts: "prompts-v1" });
    // The hold now says the step is over, and the same reply again changes nothing.
    expect((await inRun(stub, (run) => holdIn(run, 1, 0))).body).toEqual({ open: false });
    expect((await inRun(stub, (run) => replyIn(run, 1, reply({ outcome: "finished", text: "again" })))).body).toEqual({ recorded: false });
    await runDurableObjectAlarm(stub);
    expect(fake.isRunning()).toBe(false);
    expect((await containerRows(runId))[0]!.ended_at).not.toBeNull();
  });

  it("that waits parks the run; the answer is delivered as a new seam 2 step, in a new container", async () => {
    const { stub, image, fake } = await startedSeam2();
    await inRun(stub, (run) => openWaitIn(run, { callId: "adk-call-1", name: "ask_owner", args: { question: "Notice period?" } }));
    await inRun(stub, (run) => replyIn(run, 1, reply({ outcome: "waiting", waiting: { invocation_id: "e-1", call_id: "adk-call-1", name: "ask_owner", args: { question: "Notice period?" } } })));
    await parked(stub);
    await runDurableObjectAlarm(stub);
    expect(fake.isRunning()).toBe(false);
    await stub.answer("adk-call-1", { status: "answered", answer: "one month" }, "reply");
    await runDurableObjectAlarm(stub);
    expect(image.sent[1]).toMatchObject({ step: 2, body: { resume: { call_id: "adk-call-1", response: { status: "answered", answer: "one month" } } } });
    await inRun(stub, (run) => replyIn(run, 2, reply({ outcome: "finished", text: "one month" })));
    const { steps } = await finished(stub);
    expect(steps.map((s) => [s.kind, s.outcome])).toEqual([
      ["start", "waiting"],
      ["resume", "finished"],
    ]);
    expect((await stub.waits())[0]).toMatchObject({ state: "answered", deliveredBy: "resume" });
  });

  it("past its longest time is lost: its container is stopped, and a start ends the run failed", async () => {
    const { stub, fake } = await startedSeam2();
    await inRun(stub, (_, state) => {
      state.storage.sql.exec("UPDATE run_steps SET started_at = ?", new Date(Date.now() - (LONGEST_STEP_SECONDS + 1) * 1000).toISOString());
    });
    await runDurableObjectAlarm(stub);
    const { steps } = await failed(stub);
    expect(steps[0]).toMatchObject({ outcome: "failed", detail: `the step ran past ${LONGEST_STEP_SECONDS / 60} minutes, so it was stopped` });
    expect(fake.isRunning()).toBe(false);
    expect((await inRun(stub, (run) => holdIn(run, 1, 0))).body).toEqual({ open: false });
  });

  it("whose container stopped is lost", async () => {
    const { stub, fake } = await startedSeam2();
    await fake.container.destroy();
    await runDurableObjectAlarm(stub);
    const { steps } = await failed(stub);
    expect(steps[0]).toMatchObject({ outcome: "failed", detail: "the step was lost: its container stopped during it" });
  });

  it("is kept open by the meter's sweep while its container runs, and ended by it once its container has gone", async () => {
    const { stub, fake, runId } = await startedSeam2();
    const { id } = (await env.DB.prepare("SELECT id FROM container_runs WHERE run_id = ?").bind(runId).first<{ id: number }>())!;
    expect(await stub.endStrandedContainerRun(id)).toBe("stepping");
    await fake.container.destroy();
    expect(await stub.endStrandedContainerRun(id)).toBe("ended");
    const { steps } = await failed(stub);
    expect(steps[0]).toMatchObject({ outcome: "failed", detail: "the step was lost: its container stopped during it" });
    expect((await containerRows(runId))[0]!.ended_at).not.toBeNull();
  });

  it("fails with why when its reply is not in its seam version's shape", async () => {
    const { stub } = await startedSeam2();
    await inRun(stub, (run) => replyIn(run, 1, { seam: 1, image: TAG, prompts: "prompts-v1", outcome: "finished" }));
    const { steps } = await failed(stub);
    expect(steps[0]!.detail).toContain("SeamMismatch");
  });

  it("refuses a hold or reply for a step it does not have", async () => {
    const { stub } = await startedSeam2();
    expect((await inRun(stub, (run) => holdIn(run, 9, 0))).status).toBe(404);
    expect((await inRun(stub, (run) => replyIn(run, 9, reply({ outcome: "finished" })))).status).toBe(404);
  });
});

describe("a run with Chrome", () => {
  it("starts its containers at standard-1, and each meter row names that size and the run's site", async () => {
    const { stub, fake, runId } = await startedSeam2({ browser: true, site: "example.com" });
    expect(fake.calls.find((c) => c[0] === "start")![1]).toMatchObject({ instance: "standard-1", enableInternet: false });
    expect((await stub.steps())[0]).toMatchObject({ size: "standard-1", seam: 2, chrome: CHROME });
    expect(await containerRows(runId)).toEqual([{ size: "standard-1", site: "example.com", ended_at: null }]);
    expect((await stub.record())!.site).toBe("example.com");
  });

  it("refuses a site that is not a main domain", async () => {
    const image = acceptsAll();
    const { begin } = await runWith(image.agent, { browser: true, site: "https://example.com/x" }, { container: { seam: 2 } });
    expect(await refusal(begin())).toContain("main domain");
  });
});

describe("the user's locale and time zone", () => {
  it("hold a first sitting's request while the step is young, and stop holding after the hold time", async () => {
    const { stub } = await startedSeam2({ browser: true });
    expect((await inRun(stub, (run) => settingsIn(run, 0))).body).toEqual({ settings: null, holding: true });
    await inRun(stub, (_, state) => {
      state.storage.sql.exec("UPDATE run_steps SET started_at = ?", new Date(Date.now() - (SETTINGS_HOLD_SECONDS + 1) * 1000).toISOString());
    });
    expect((await inRun(stub, (run) => settingsIn(run, 0))).body).toEqual({ settings: null, holding: false });
  });

  it("are kept from the user's first remote view only, and every sitting gets them", async () => {
    const chief = env.CHIEF.getByName(USER);
    expect(await chief.keepBrowserSettings(USER, { locale: "en-IN", timeZone: "Asia/Kolkata" })).toMatchObject({ locale: "en-IN", timeZone: "Asia/Kolkata" });
    expect(await chief.keepBrowserSettings(USER, { locale: "de-DE", timeZone: "Europe/Berlin" })).toMatchObject({ locale: "en-IN", timeZone: "Asia/Kolkata" });
    const { stub } = await startedSeam2({ browser: true });
    expect((await inRun(stub, (run) => settingsIn(run, 0))).body).toEqual({ settings: { locale: "en-IN", timeZone: "Asia/Kolkata" }, holding: false });
  });
});

describe("the remote view's links", () => {
  const upgrade = (key: string, locale = "en-IN", tz = "Asia/Kolkata") =>
    new Request(`http://run${VIEW_SOCKET_PATH}?k=${encodeURIComponent(key)}&locale=${locale}&tz=${encodeURIComponent(tz)}`, { headers: { upgrade: "websocket" } });

  async function viewableRun(userId = USER) {
    const image = acceptsAll();
    const views: Request[] = [];
    const ran = await runWith(image.agent, { browser: true }, { userId, container: { seam: 2, view: (r) => (views.push(r), new Response("view", { status: 200 })) } });
    await ran.begin();
    await stepRunning(ran.stub);
    await viewOpen(ran.stub);
    return { ...ran, views };
  }

  it("are made only for the run's own user, while it has a browser open", async () => {
    const { stub } = await viewableRun();
    expect(await refusal(stub.mintViewLink("someone-else"))).toContain("not yours");
    expect(await stub.mintViewLink(USER)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const plain = await runWith(acceptsAll().agent, {}, { container: { seam: 2 } });
    await plain.begin();
    expect(await refusal(plain.stub.mintViewLink(USER))).toContain("no browser open");
  });

  it("are not made, opened or spent while the step's browser is still starting, and work once its image has accepted the step", async () => {
    const image = acceptsLater();
    const views: Request[] = [];
    const { stub, begin } = await runWith(image.agent, { browser: true }, { container: { seam: 2, view: (r) => (views.push(r), new Response("view", { status: 200 })) } });
    await begin();
    await stepRunning(stub);
    try {
      expect(await stub.viewNow()).toBe("starting");
      expect(await refusal(stub.mintViewLink(USER))).toContain("browser is starting");
      // A link, and an opened link's key, from before this step.
      const token = await inRun(stub, (_, state) => mintViewLink(state.storage.sql, new Date()));
      const spare = (await inRun(stub, async (_, state) => openViewLink(state.storage.sql, await mintViewLink(state.storage.sql, new Date()), new Date()))) as { key: string };
      expect(await stub.openViewLink(USER, token)).toEqual({ refused: "starting" });
      expect((await stub.fetch(upgrade(spare.key))).status).toBe(409);
      expect(views).toHaveLength(0);
      image.accept();
      await viewOpen(stub);
      expect(await stub.openViewLink(USER, token)).toEqual({ key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
      expect(await (await stub.fetch(upgrade(spare.key))).text()).toBe("view");
    } finally {
      image.accept();
    }
  });

  it("open once, then never again, and end within minutes", async () => {
    const { stub } = await viewableRun();
    const token = await stub.mintViewLink(USER);
    expect(await stub.openViewLink(USER, token)).toEqual({ key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(await stub.openViewLink(USER, token)).toEqual({ refused: "used" });
    expect(await stub.openViewLink(USER, "x".repeat(43))).toEqual({ refused: "unknown" });
    const old = await stub.mintViewLink(USER, new Date(Date.now() - (VIEW_LINK_SECONDS + 1) * 1000));
    expect(await stub.openViewLink(USER, old)).toEqual({ refused: "expired" });
  });

  it("forward the socket to the container once per opened link, keeping the user's settings the first time", async () => {
    const { stub, views } = await viewableRun();
    const opened = (await stub.openViewLink(USER, await stub.mintViewLink(USER))) as { key: string };
    const first = await stub.fetch(upgrade(opened.key));
    expect(await first.text()).toBe("view");
    expect(new URL(views[0]!.url).pathname).toBe("/v1/view");
    expect((await stub.fetch(upgrade(opened.key))).status).toBe(403);
    expect(await env.CHIEF.getByName(USER).browserSettings(USER)).toMatchObject({ locale: "en-IN", timeZone: "Asia/Kolkata" });
    // A later view from another device changes nothing.
    const again = (await stub.openViewLink(USER, await stub.mintViewLink(USER))) as { key: string };
    await stub.fetch(upgrade(again.key, "de-DE", "Europe/Berlin"));
    expect(await env.CHIEF.getByName(USER).browserSettings(USER)).toMatchObject({ locale: "en-IN", timeZone: "Asia/Kolkata" });
  });

  it("refuse a key not spent within its minute, a request that is no WebSocket, and a made-up time zone", async () => {
    // A user whose browser has never reported its settings.
    const user = await addUser();
    const { stub } = await viewableRun(user);
    const old = new Date(Date.now() - (VIEW_KEY_SECONDS + 1) * 1000);
    const opened = (await stub.openViewLink(user, await stub.mintViewLink(user, old), old)) as { key: string };
    expect((await stub.fetch(upgrade(opened.key))).status).toBe(403);
    const fresh = (await stub.openViewLink(user, await stub.mintViewLink(user))) as { key: string };
    expect((await stub.fetch(new Request(`http://run${VIEW_SOCKET_PATH}?k=${fresh.key}`))).status).toBe(426);
    const third = (await stub.openViewLink(user, await stub.mintViewLink(user))) as { key: string };
    await stub.fetch(upgrade(third.key, "en-IN", "Mars/Olympus"));
    expect(await env.CHIEF.getByName(user).browserSettings(user)).toBeNull();
  });

  it("Done answers the record holding the container for the user", async () => {
    const { stub } = await viewableRun();
    expect(await refusal(stub.viewDone(USER))).toContain("nothing in this run is waiting for Done");
    await inRun(stub, (run) => openWaitIn(run, { callId: "browser-check-1", name: "ask_owner", args: { question: "Use the page in the remote view, then press Done." }, hold: true }));
    const done = await stub.viewDone(USER);
    expect(done).toMatchObject({ changed: true, wait: { state: "answered", result: { status: "answered", answer: "done" } } });
  });
});
