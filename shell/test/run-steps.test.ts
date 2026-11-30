// A run's steps in its containers, through the real `Run` object and its
// alarm, with a stand-in for Cloudflare's container API (run-fixture.ts):
// the first step is queued at begin and taken by the alarm; a waiting call
// opens its record and parks the run with its container stopped; an answer
// closes the record once and is delivered once, in a new container on the
// run's own tag, whatever tag new runs start on; an unanswered wait takes its
// timeout path by itself; an answer during the hold reaches the live
// container; a failed delivery is tried again; a run that finishes ends its
// open waits; a browser run's state is saved before its container stops and
// restored first on every cold resume.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { answerFiles } from "../src/agent/cos";
import { browserStateKey, putUserFile, userFileKey, type FileStore } from "../src/files";
import { importVaultKey } from "../src/vault";
import { readCurrentImage } from "../src/agent/images";
import { NoImageReleased, startAgentRun } from "../src/agent/start-run";
import { RUN_STEPS, runObjectName, type Run } from "../src/objects/run";
import { WAIT_POLICIES } from "../src/objects/waits";
import v1Check from "../../testdata/seam/v1/check.reply.json";
import { fakeContainer, IMAGE_MAP } from "./fake-container";
import { addUser, refusal } from "./objects-fixture";
import { ended, failed, finished, finishedWith, fireAlarm, openWaitIn, parked, pollWaitIn, runWith, settle, TAG, USER, waiting, type Agent } from "./run-fixture";
import { VAULT_KEY } from "./test-plugin";

beforeEach(() => addUser(USER));

const posts = (fake: ReturnType<typeof fakeContainer>) => fake.calls.filter((c) => c[0] === "post").map((c) => c[3] as Record<string, unknown>);
const starts = (fake: ReturnType<typeof fakeContainer>) => fake.calls.filter((c) => c[0] === "start").map((c) => (c[1] as { image: string }).image);

// A run's storage as a Worker before storage step 6 left it: without the
// steps' versions and meter rows, the run's site, or the remote-view links.
const undoStep6 = (sql: SqlStorage): void => {
  for (const column of ["seam", "adk", "chrome", "container_run", "container_closed"]) sql.exec(`ALTER TABLE run_steps DROP COLUMN ${column}`);
  sql.exec("ALTER TABLE run DROP COLUMN site");
  sql.exec("DROP TABLE view_links");
};

// An agent that asks the owner on its start (opening the record as the
// image's tool does) and finishes with whatever its resume delivers.
const asksThenFinishes = (callId = "adk-call-1"): Agent => async (body, run) => {
  if (body.start) {
    await openWaitIn(run, { callId, name: "ask_owner", args: { question: "Notice period?" } });
    return waiting(callId);
  }
  const resume = body.resume as { response: Record<string, unknown> };
  return finishedWith(String(resume.response.answer ?? resume.response.status));
};

describe("a run's first step", () => {
  it("is queued at begin and taken by the alarm, in a container on the run's own tag, which is stopped after it", async () => {
    const { stub, fake, begin } = await runWith(() => finishedWith("Used SQL daily for 4 years"));
    await begin();
    const { record, steps } = await finished(stub);
    expect(record).toMatchObject({ state: "finished", imageTag: TAG, promptVersion: "prompts-v1" });
    expect(steps).toMatchObject([{ kind: "start", imageTag: TAG, prompts: "prompts-v1", outcome: "finished", detail: "Used SQL daily for 4 years", size: "basic" }]);
    // How long its container took to answer, as the Worker timed it.
    expect(steps[0]!.readyMs).toBeGreaterThanOrEqual(0);
    expect(fake.calls.find((c) => c[0] === "start")![1]).toMatchObject({ image: IMAGE_MAP[TAG], instance: "basic", enableInternet: false });
    expect(posts(fake)[0]).toMatchObject({ seam: 1, start: { text: "Which fact?" } });
    expect(fake.isRunning()).toBe(false);
    expect((await stub.moves()).map((m) => m.to)).toEqual(["running", "finished"]);
    expect(await env.DB.prepare("SELECT finished_at FROM agent_runs WHERE run_id = ?").bind(record.runId).first<{ finished_at: string }>()).toMatchObject({ finished_at: expect.any(String) });
  });

  it("that fails ends the run failed, its step failed and its container stopped", async () => {
    const { stub, fake, begin } = await runWith(() => ({ outcome: "failed", error: { kind: "model_refused", message: "budget_spent: this month's budget is spent" } }));
    await begin();
    const { record, steps } = await failed(stub);
    expect(record.state).toBe("failed");
    expect((await stub.moves()).map((m) => [m.from, m.to])).toEqual([
      [null, "running"],
      ["running", "failed"],
    ]);
    expect(steps).toMatchObject([{ kind: "start", outcome: "failed", detail: "model_refused: budget_spent: this month's budget is spent" }]);
    expect(fake.isRunning()).toBe(false);
  });

  it("is refused for a tag not in this Worker version's image map, and the run ends", async () => {
    const { stub, fake, begin } = await runWith(() => finishedWith("x"), {}, { tag: "agent-v0.0.9-1" });
    await begin();
    const { record, steps } = await failed(stub);
    expect(steps[0]!.detail).toContain("not in this Worker version's image map");
    // No container started, so it has no size or start time.
    expect(steps[0]).toMatchObject({ size: null, readyMs: null });
    expect(fake.calls).toEqual([]);
    expect(record.promptVersion).toBeNull();
  });

  it("whose image answers as another tag keeps the time it took to answer, and why it was refused", async () => {
    const { stub, fake, begin } = await runWith(() => finishedWith("x"), {}, { container: { infoTag: "agent-v0.1.0-2" } });
    await begin();
    const { steps } = await failed(stub);
    expect(steps[0]!.detail).toContain("SeamMismatch");
    expect(steps[0]!.readyMs).toBeGreaterThanOrEqual(0);
    expect(steps[0]!.refusal).toBe("SeamMismatch: started tag agent-v0.1.0-1, but the image says it is agent-v0.1.0-2");
    expect(fake.isRunning()).toBe(false);
  });

  it("that stops on a call no waiting tool knows ends the run, rather than parking it on a wait that could not end", async () => {
    const { stub, begin } = await runWith(() => waiting("adk-x", "book_a_flight", {}));
    await begin();
    const { steps } = await failed(stub);
    expect(steps[0]).toMatchObject({ outcome: "failed", detail: expect.stringContaining("book_a_flight is not one of the waiting tools") });
    expect(await stub.waits()).toEqual([]);
  });
});

describe("a run that waits", () => {
  it("parks on its waiting call with the record open and its container stopped, listed on the user's Chief", async () => {
    const { runId, stub, fake, begin } = await runWith(asksThenFinishes());
    await begin();
    const { steps } = await parked(stub);
    expect(steps).toMatchObject([{ kind: "start", outcome: "waiting", detail: "ask_owner adk-call-1" }]);
    expect(fake.isRunning()).toBe(false);
    const [wait] = await stub.waits();
    expect(wait).toMatchObject({ callId: "adk-call-1", invocationId: "e-1", name: "ask_owner", args: { question: "Notice period?" }, state: "open", nextStep: "stop", holdUntil: null });
    expect(Date.parse(wait!.timeoutAt) - Date.parse(wait!.openedAt)).toBe(WAIT_POLICIES.ask_owner.timeoutSeconds * 1000);
    expect((await env.CHIEF.getByName(USER).waitingList(USER)).filter((w) => w.runId === runId)).toMatchObject([{ callId: "adk-call-1", name: "ask_owner" }]);
    // The alarm is set for the timeout, and nothing else is due.
    expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(Date.parse(wait!.timeoutAt));
  });

  it("opens its record from the step's reply when the image did not open it, as an image before T22 would", async () => {
    const { stub, begin } = await runWith((body) => (body.start ? waiting("adk-old") : finishedWith("ok")));
    await begin();
    await parked(stub);
    expect(await stub.waits()).toMatchObject([{ callId: "adk-old", state: "open" }]);
  });

  it("takes an answer once, delivered once in a new container on its own tag, and a second answer changes nothing", async () => {
    const { runId, stub, fake, begin } = await runWith(asksThenFinishes(), {}, { tag: "agent-v0.1.0-2" });
    await begin();
    await parked(stub);
    // A newer tag ships while it waits: new runs would start on it.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES ('agent-v0.1.0-3', 'sha256:ccc', 1, 'prompts-v1', 'abc', '2026-11-29T00:00:00Z')"),
      env.DB.prepare("INSERT INTO agent_image_releases (tag, kind, at, by) VALUES ('agent-v0.1.0-3', 'release', '2026-11-29T00:00:00Z', 'https://github.com/o/r/actions/runs/1')"),
    ]);

    const first = await stub.answer("adk-call-1", { status: "answered", answer: "one month" }, "reply");
    expect(first).toMatchObject({ changed: true, wait: { state: "answered", closedBy: "reply", result: { status: "answered", answer: "one month" } } });
    const { steps } = await finished(stub);
    expect(steps.map((s) => [s.kind, s.imageTag, s.outcome])).toEqual([
      ["start", "agent-v0.1.0-2", "waiting"],
      ["resume", "agent-v0.1.0-2", "finished"],
    ]);
    expect(steps[1]).toMatchObject({ callId: "adk-call-1", detail: "one month" });
    // Each step's own container has its own size and start time.
    expect(steps.map((s) => [s.size, typeof s.readyMs])).toEqual([
      ["basic", "number"],
      ["basic", "number"],
    ]);
    expect(starts(fake)).toEqual([IMAGE_MAP["agent-v0.1.0-2"], IMAGE_MAP["agent-v0.1.0-2"]]);
    expect(posts(fake)[1]).toMatchObject({ resume: { invocation_id: "e-1", call_id: "adk-call-1", name: "ask_owner", response: { status: "answered", answer: "one month" } } });
    expect((await stub.waits())[0]).toMatchObject({ deliveredBy: "resume", deliveredAt: expect.any(String) });
    expect((await env.CHIEF.getByName(USER).waitingList(USER)).filter((w) => w.runId === runId)).toEqual([]);

    const second = await stub.answer("adk-call-1", { status: "answered", answer: "two months" }, "reply");
    expect(second).toMatchObject({ changed: false, wait: { result: { answer: "one month" } } });
    expect(await stub.steps()).toHaveLength(2);
    expect((await stub.moves()).map((m) => m.to)).toEqual(["running", "parked", "running", "finished"]);
  });

  it("parked on storage step 3, wakes on step 4 (its steps' container size and start time) and goes on: its answer is delivered in a new container", async () => {
    const { runId, stub: before, fake, begin } = await runWith(asksThenFinishes());
    await begin();
    await parked(before);
    // Its storage as a Worker of step 3 left it: without step 4's three
    // columns or its row, nor step 5's (which only widens run's states), nor
    // step 6's.
    expect(RUN_STEPS).toHaveLength(6);
    expect(RUN_STEPS[3]!.name).toBe("step container size and start time");
    await runInDurableObject(before, (_run, state) => {
      undoStep6(state.storage.sql);
      state.storage.sql.exec("ALTER TABLE run_steps DROP COLUMN refusal");
      state.storage.sql.exec("ALTER TABLE run_steps DROP COLUMN ready_ms");
      state.storage.sql.exec("ALTER TABLE run_steps DROP COLUMN size");
      state.storage.sql.exec("DELETE FROM _sql_schema_migrations WHERE step >= 4");
    });
    expect(await refusal(before.evict())).toContain("wake this object again");

    // A new instance applies steps 4 to 6 before anything reaches it; its
    // container is attached again, as Cloudflare attaches it to every instance.
    const stub = env.RUN.getByName(runObjectName(USER, runId));
    expect(await stub.wakeUpgrade()).toEqual({ from: 3, to: 6 });
    await runInDurableObject(stub, (_run, state) => {
      Object.defineProperty(state, "container", { value: fake.container, configurable: true });
    });
    expect(await stub.record()).toMatchObject({ state: "parked" });
    expect(await stub.waits()).toMatchObject([{ callId: "adk-call-1", state: "open" }]);

    expect((await stub.answer("adk-call-1", { status: "answered", answer: "one month" }, "reply")).changed).toBe(true);
    const { record, steps } = await finished(stub);
    expect(record).toMatchObject({ state: "finished", imageTag: TAG });
    // The step taken before the upgrade has no figures; the one after has
    // them, and the versions it met.
    expect(steps.map((s) => [s.kind, s.outcome, s.size, typeof s.readyMs, s.seam, s.adk, s.chrome])).toEqual([
      ["start", "waiting", null, "object", null, null, null],
      ["resume", "finished", "basic", "number", 1, "2.15.0", null],
    ]);
    expect(steps[1]).toMatchObject({ callId: "adk-call-1", detail: "one month" });
    expect(starts(fake)).toEqual([IMAGE_MAP[TAG], IMAGE_MAP[TAG]]);
    expect(fake.isRunning()).toBe(false);
  });

  it("parked on storage step 4, wakes on step 5 (the failed run state) with its record as it was, and can then end failed", async () => {
    // Its delivery stops on a call no waiting tool knows, after the agent took the result: the run ends failed.
    const agent: Agent = (body) => (body.start ? waiting("adk-call-1") : waiting("adk-x", "book_a_flight", {}));
    const { runId, stub: before, fake, begin } = await runWith(agent, { browser: true, waitTimeoutSeconds: 120 });
    await begin();
    await parked(before);
    const record = await before.record();
    // Its storage as a Worker of step 4 left it: the run table allows no failed state.
    expect(RUN_STEPS[4]!.name).toBe("failed run state");
    await runInDurableObject(before, (_run, state) => {
      const sql = state.storage.sql;
      const columns = "only, run_id, user_id, type, state, image_tag, prompt_version, created_at, updated_at, start_text, mail, wait_timeout_seconds, browser";
      sql.exec(`CREATE TABLE run_step4 (
        only INTEGER PRIMARY KEY CHECK (only = 1), run_id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'parked', 'finished')), image_tag TEXT NOT NULL, prompt_version TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, start_text TEXT, mail TEXT, wait_timeout_seconds INTEGER,
        browser INTEGER NOT NULL DEFAULT 0 CHECK (browser IN (0, 1)))`);
      undoStep6(sql);
      sql.exec(`INSERT INTO run_step4 (${columns}) SELECT ${columns} FROM run`);
      sql.exec("DROP TABLE run");
      sql.exec("ALTER TABLE run_step4 RENAME TO run");
      sql.exec("DELETE FROM _sql_schema_migrations WHERE step >= 5");
      expect(() => sql.exec("UPDATE run SET state = 'failed'")).toThrow(/CHECK constraint/);
    });
    expect(await refusal(before.evict())).toContain("wake this object again");

    const stub = env.RUN.getByName(runObjectName(USER, runId));
    expect(await stub.wakeUpgrade()).toEqual({ from: 4, to: 6 });
    await runInDurableObject(stub, (_run, state) => {
      Object.defineProperty(state, "container", { value: fake.container, configurable: true });
    });
    expect(await stub.record()).toEqual(record);
    expect((await stub.storageSteps()).map((s) => s.name).slice(-2)).toEqual(["failed run state", "step versions, the run's site and remote-view links"]);

    await stub.answer("adk-call-1", { status: "answered", answer: "one month" }, "reply");
    const { record: ended_, steps } = await failed(stub);
    expect(ended_).toMatchObject({ state: "failed", browser: true, waitTimeoutSeconds: 120 });
    expect(steps.at(-1)).toMatchObject({ kind: "resume", outcome: "failed", detail: expect.stringContaining("book_a_flight is not one of the waiting tools") });
    expect((await stub.moves()).map((m) => m.to)).toEqual(["running", "parked", "running", "failed"]);
  });

  it("takes its timeout path by itself when nobody answers: the defined next step is its function response", async () => {
    const { stub, begin } = await runWith(asksThenFinishes(), { waitTimeoutSeconds: 60 });
    await begin();
    await parked(stub);
    const [wait] = await stub.waits();
    expect(Date.parse(wait!.timeoutAt) - Date.parse(wait!.openedAt)).toBe(60_000);
    await fireAlarm(stub, "UPDATE waits SET timeout_at = '2026-01-01T00:00:00.000Z'");
    const { steps } = await finished(stub);
    expect(steps.at(-1)).toMatchObject({ kind: "resume", outcome: "finished", detail: "timed_out" });
    const [closed] = await stub.waits();
    expect(closed).toMatchObject({ state: "timed_out", closedBy: "timeout", result: { status: "timed_out", next_step: "stop" }, deliveredBy: "resume" });
    // An answer after the timeout finds the record closed.
    expect(await stub.answer("adk-call-1", { status: "answered", answer: "too late" }, "reply")).toMatchObject({ changed: false, wait: { state: "timed_out" } });
  });
});

describe("an answer while the container is held open (hot)", () => {
  it("reaches the live container through its long poll, consumed there once, and the run finishes in the same step", async () => {
    const agent: Agent = async (_body, run) => {
      await openWaitIn(run, { callId: "adk-hot", name: "ask_owner", args: { question: "Notice period?" }, hold: true });
      // The owner answers while the tool polls: a request of its own to the
      // same object.
      setTimeout(() => void run.answer("adk-hot", { status: "answered", answer: "one month" }, "reply"), 30);
      const polled = await pollWaitIn(run, "adk-hot", 20);
      return finishedWith(String((polled.body.result as Record<string, unknown>).answer));
    };
    const { stub, begin } = await runWith(agent);
    await begin();
    const { steps } = await finished(stub);
    expect(steps).toMatchObject([{ kind: "start", outcome: "finished", detail: "one month" }]);
    const [wait] = await stub.waits();
    expect(wait).toMatchObject({ state: "answered", deliveredBy: "live" });
    expect(Date.parse(wait!.holdUntil!) - Date.parse(wait!.openedAt)).toBe(10 * 60_000);
  });

  it("goes cold when the hold ends unanswered: the run parks, and a later answer is delivered once, in a new container", async () => {
    const agent: Agent = async (body, run) => {
      if (body.resume) return finishedWith(String((body.resume as { response: { answer: string } }).response.answer));
      await openWaitIn(run, { callId: "adk-cold", name: "ask_owner", args: { question: "Notice period?" }, hold: true });
      return waiting("adk-cold");
    };
    const { stub, begin } = await runWith(agent);
    await begin();
    await parked(stub);
    // The hold is over: a poll now says so at once.
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("UPDATE waits SET hold_until = '2026-01-01T00:00:00.000Z'");
    });
    expect((await runInDurableObject(stub, (run: Run) => pollWaitIn(run, "adk-cold", 5))).body).toEqual({ closed: false, holding: false });
    await stub.answer("adk-cold", { status: "answered", answer: "one month" }, "reply");
    const { steps } = await finished(stub);
    expect(steps.map((s) => s.kind)).toEqual(["start", "resume"]);
    expect((await stub.waits())[0]).toMatchObject({ deliveredBy: "resume" });
    // The result went to the resume: a late poll of the old container's is refused.
    expect((await runInDurableObject(stub, (run: Run) => pollWaitIn(run, "adk-cold"))).status).toBe(409);
  });

  it("answered after the tool stopped polling but before the run parked, is delivered once, cold", async () => {
    const agent: Agent = async (body, run) => {
      if (body.resume) return finishedWith("took it");
      await openWaitIn(run, { callId: "adk-edge", name: "ask_owner", args: { question: "Notice period?" } });
      await run.answer("adk-edge", { status: "answered", answer: "one month" }, "reply");
      return waiting("adk-edge");
    };
    const { stub, begin } = await runWith(agent);
    await begin();
    const { steps } = await finished(stub);
    expect(steps.map((s) => [s.kind, s.outcome])).toEqual([
      ["start", "waiting"],
      ["resume", "finished"],
    ]);
    expect((await stub.waits())[0]).toMatchObject({ deliveredBy: "resume" });
  });
});

describe("a delivery that fails", () => {
  it("parks the run again, is tried again after its delay, and then goes through", async () => {
    let resumes = 0;
    const agent: Agent = async (body, run) => {
      if (body.start) {
        await openWaitIn(run, { callId: "adk-r", name: "ask_owner", args: { question: "Notice period?" } });
        return waiting("adk-r");
      }
      resumes++;
      return resumes === 1 ? { outcome: "failed", error: { kind: "agent_error", message: "the container tripped" } } : finishedWith("done");
    };
    const { stub, fake, begin } = await runWith(agent);
    await begin();
    await parked(stub);
    await stub.answer("adk-r", { status: "answered", answer: "one month" }, "reply");
    await settle(stub, (r, s) => r.state === "parked" && s.length === 2);
    const [wait] = await stub.waits();
    expect(wait).toMatchObject({ failedDeliveries: 1, lastError: "agent_error: the container tripped", deliveredAt: null });
    expect(Date.parse(wait!.nextDeliveryAt!) - Date.now()).toBeGreaterThan(50_000);
    expect(fake.isRunning()).toBe(false);
    await fireAlarm(stub, "UPDATE waits SET next_delivery_at = '2026-01-01T00:00:00.000Z'");
    const { steps } = await finished(stub);
    expect(steps.map((s) => s.outcome)).toEqual(["waiting", "failed", "finished"]);
    expect((await stub.moves()).map((m) => m.to)).toEqual(["running", "parked", "running", "parked", "running", "finished"]);
  });

  it("waits for Deliver again once its retries are spent", async () => {
    const agent: Agent = async (body, run) => {
      if (body.start) {
        await openWaitIn(run, { callId: "adk-s", name: "ask_owner", args: { question: "Notice period?" } });
        return waiting("adk-s");
      }
      return { outcome: "failed", error: { kind: "agent_error", message: "still down" } };
    };
    const { stub, begin } = await runWith(agent);
    await begin();
    await parked(stub);
    await stub.answer("adk-s", { status: "answered", answer: "one month" }, "reply");
    for (let n = 2; n <= 5; n++) {
      await settle(stub, (r, s) => r.state === "parked" && s.length === n);
      if (n < 5) await fireAlarm(stub, "UPDATE waits SET next_delivery_at = '2026-01-01T00:00:00.000Z' WHERE next_delivery_at IS NOT NULL");
    }
    const [spent] = await stub.waits();
    expect(spent).toMatchObject({ failedDeliveries: 4, nextDeliveryAt: null, deliveredAt: null });
    // Nothing is due: no alarm until someone delivers it again.
    expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
    await stub.deliverAgain("adk-s");
    await settle(stub, (r, s) => r.state === "parked" && s.length === 6);
    expect(await refusal(stub.deliverAgain("adk-none"))).toContain("has no result waiting to be delivered");
  });
});

describe("a run that finishes with a wait still open", () => {
  it("ends the wait in the same turn: off the user's list, nothing to deliver, and an answer after changes nothing", async () => {
    const agent: Agent = async (_body, run) => {
      await openWaitIn(run, { callId: "adk-e", name: "ask_owner", args: { question: "Notice period?" } });
      return { outcome: "failed", error: { kind: "agent_error", message: "the reply was lost" } };
    };
    const { runId, stub, begin } = await runWith(agent);
    await begin();
    await failed(stub);
    const [ended] = await stub.waits();
    expect(ended).toMatchObject({ state: "ended", closedBy: "finish", result: { status: "run_finished" }, nextDeliveryAt: null, deliveredAt: null });
    expect((await env.CHIEF.getByName(USER).waitingList(USER)).filter((w) => w.runId === runId)).toEqual([]);
    expect(await stub.answer("adk-e", { status: "answered", answer: "one month" }, "reply")).toMatchObject({ changed: false, wait: { state: "ended" } });
    expect(await refusal(stub.deliverAgain("adk-e"))).toContain("has failed, so nothing more is delivered to it");
    expect(await runInDurableObject(stub, (run: Run) => pollWaitIn(run, "adk-e"))).toMatchObject({ status: 409, body: { error: expect.stringContaining("finished before adk-e was answered") } });
  });
});

describe("a step whose object's instance ended during it", () => {
  it("is recorded lost at the next alarm: a lost start ends the run", async () => {
    const { stub, begin } = await runWith(() => finishedWith("never"), { text: undefined });
    await begin();
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("INSERT INTO run_steps (kind, image_tag, started_at) VALUES ('start', ?, '2026-11-29T10:00:00.000Z')", TAG);
    });
    await fireAlarm(stub, "SELECT 1");
    const { steps } = await failed(stub);
    expect(steps).toMatchObject([{ kind: "start", outcome: "failed", detail: "the step was lost: the object's instance ended during it" }]);
  });

  it("is recorded lost at the next alarm: a lost delivery parks the run, and is tried again", async () => {
    const { stub, begin } = await runWith(asksThenFinishes());
    await begin();
    await parked(stub);
    // As if an instance took the delivery and ended during it.
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE waits SET state = 'answered', result = '{\"status\":\"answered\",\"answer\":\"one month\"}', closed_at = '2026-11-29T10:00:00.000Z', closed_by = 'reply', next_delivery_at = '2026-11-29T10:00:00.000Z'",
      );
      sql.exec("UPDATE run SET state = 'running'");
      sql.exec("INSERT INTO run_steps (kind, call_id, image_tag, started_at) VALUES ('resume', 'adk-call-1', ?, '2026-11-29T10:00:01.000Z')", TAG);
    });
    await fireAlarm(stub, "SELECT 1");
    const { steps } = await settle(stub, (r, s) => r.state === "parked" && s.every((x) => x.endedAt));
    expect(steps.at(-1)).toMatchObject({ kind: "resume", outcome: "failed", detail: "the step was lost: the object's instance ended during it" });
    expect((await stub.waits())[0]).toMatchObject({ failedDeliveries: 1, deliveredAt: null, nextDeliveryAt: expect.any(String) });
    await fireAlarm(stub, "UPDATE waits SET next_delivery_at = '2026-01-01T00:00:00.000Z'");
    expect((await finished(stub)).steps.at(-1)).toMatchObject({ kind: "resume", outcome: "finished", detail: "one month" });
  });

  it("is recorded lost at the next alarm: a delivery lost before its run moved to running is counted failed too, and waits its delay", async () => {
    const { stub, fake, begin } = await runWith(asksThenFinishes());
    await begin();
    await parked(stub);
    // As if an instance began the delivery and ended while its container started.
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE waits SET state = 'answered', result = '{\"status\":\"answered\",\"answer\":\"one month\"}', closed_at = '2026-11-29T10:00:00.000Z', closed_by = 'reply', next_delivery_at = '2026-11-29T10:00:00.000Z'",
      );
      sql.exec("INSERT INTO run_steps (kind, call_id, image_tag, started_at) VALUES ('resume', 'adk-call-1', ?, '2026-11-29T10:00:01.000Z')", TAG);
    });
    await fireAlarm(stub, "SELECT 1");
    const { record, steps } = await settle(stub, (r, s) => r.state === "parked" && s.every((x) => x.endedAt));
    expect(record.state).toBe("parked");
    expect(steps).toHaveLength(2);
    const [wait] = await stub.waits();
    expect(wait).toMatchObject({ failedDeliveries: 1, lastError: "the step was lost: the object's instance ended during it", deliveredAt: null });
    expect(Date.parse(wait!.nextDeliveryAt!) - Date.now()).toBeGreaterThan(50_000);
    expect(starts(fake)).toHaveLength(1);
    await fireAlarm(stub, "UPDATE waits SET next_delivery_at = '2026-01-01T00:00:00.000Z'");
    expect((await finished(stub)).steps.at(-1)).toMatchObject({ kind: "resume", outcome: "finished", detail: "one month" });
  });
});

describe("a step lost after its result was delivered", () => {
  it("is recorded lost, but the delivered result is not counted as a failed delivery", async () => {
    const { stub, begin } = await runWith(asksThenFinishes());
    await begin();
    await parked(stub);
    // As if an instance delivered the result, parked on the next call, and ended before the step was recorded.
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE waits SET state = 'answered', result = '{\"status\":\"answered\",\"answer\":\"one month\"}', closed_at = '2026-11-29T10:00:00.000Z', closed_by = 'reply', delivered_at = '2026-11-29T10:00:02.000Z', delivered_by = 'resume'",
      );
      sql.exec("INSERT INTO run_steps (kind, call_id, image_tag, started_at) VALUES ('resume', 'adk-call-1', ?, '2026-11-29T10:00:01.000Z')", TAG);
    });
    await fireAlarm(stub, "SELECT 1");
    const { steps } = await settle(stub, (r, s) => r.state === "parked" && s.every((x) => x.endedAt));
    expect(steps.at(-1)).toMatchObject({ kind: "resume", outcome: "failed", detail: "the step was lost: the object's instance ended during it" });
    expect((await stub.waits())[0]).toMatchObject({ failedDeliveries: 0, lastError: null, nextDeliveryAt: null, deliveredBy: "resume" });
  });
});

describe("a browser run", () => {
  const sealedStore = async (): Promise<FileStore> => ({ bucket: env.FILES, db: env.DB, vaultKey: await importVaultKey(VAULT_KEY) });
  // What reached the container, in order: each path posted, and each stop.
  const sequence = (fake: ReturnType<typeof fakeContainer>) => fake.calls.filter((c) => c[0] === "post" || c[0] === "destroy").map((c) => (c[0] === "post" ? (c[2] as string) : "stop"));

  // A browser agent: its page is `page-<n>` after its n-th step; it saves
  // that through files.cos when asked, and on a restore takes back what
  // files.cos holds. It asks twice, then finishes.
  const browserAgent = (runId: string, store: FileStore, restored: string[]): Agent => {
    let page = "";
    let stepNo = 0;
    const props = { run: runId, object: "run-object", user: USER };
    return async (body, run, path) => {
      if (path === "/v1/browser-state/save") {
        const saved = await answerFiles(new Request("http://files.cos/v1/browser-state", { method: "PUT", body: page }), props, async () => store);
        expect(saved.status).toBe(200);
        return {};
      }
      if (path === "/v1/browser-state/restore") {
        page = await (await answerFiles(new Request("http://files.cos/v1/browser-state"), props, async () => store)).text();
        restored.push(page);
        return {};
      }
      stepNo++;
      if (body.resume) expect(page).toBe(`page-${stepNo - 1}`);
      page = `page-${stepNo}`;
      if (stepNo === 3) return finishedWith("submitted");
      const callId = `adk-b${stepNo}`;
      await openWaitIn(run, { callId, name: "ask_owner", args: { question: `Question ${stepNo}?` } });
      return waiting(callId);
    };
  };

  it("saves its state through files.cos before its container stops to wait, and restores it first, once, on every cold resume", async () => {
    const store = await sealedStore();
    const runId = crypto.randomUUID();
    const restored: string[] = [];
    const { stub, fake, begin } = await runWith(browserAgent(runId, store, restored), { browser: true }, { runId });
    expect((await begin()).browser).toBe(true);
    await parked(stub);
    expect(sequence(fake)).toEqual(["/v1/run", "/v1/browser-state/save", "stop"]);
    const key = userFileKey(USER, "browser-state", runId);
    expect(new TextDecoder().decode(await (await env.FILES.get(key))!.arrayBuffer())).not.toContain("page-1");

    await stub.answer("adk-b1", { status: "answered", answer: "one month" }, "reply");
    await parked(stub, 2);
    expect(sequence(fake).slice(3)).toEqual(["/v1/browser-state/restore", "/v1/run", "/v1/browser-state/save", "stop"]);

    await stub.answer("adk-b2", { status: "answered", answer: "yes" }, "reply");
    await finished(stub);
    expect(sequence(fake).slice(7)).toEqual(["/v1/browser-state/restore", "/v1/run", "stop"]);
    expect(restored).toEqual(["page-1", "page-2"]);
  });

  it("keeps no state for a run that drives no browser", async () => {
    const { stub, fake, begin } = await runWith(asksThenFinishes());
    await begin();
    await parked(stub);
    await stub.answer("adk-call-1", { status: "answered", answer: "one month" }, "reply");
    await finished(stub);
    expect(sequence(fake)).toEqual(["/v1/run", "stop", "/v1/run", "stop"]);
  });
});

describe("a run's saved browser state", () => {
  const sealedStore = async (): Promise<FileStore> => ({ bucket: env.FILES, db: env.DB, vaultKey: await importVaultKey(VAULT_KEY) });
  const saved = async (userId: string, runId: string) => (await env.FILES.head(browserStateKey(userId, runId))) !== null;
  const seed = async (userId: string, runId: string) => putUserFile(await sealedStore(), userId, browserStateKey(userId, runId), new Uint8Array(new TextEncoder().encode(`page of ${userId}`)), new Date());

  const endings: Array<[string, Agent, Partial<Parameters<typeof runWith>[1]>, (stub: DurableObjectStub<Run>) => Promise<void>]> = [
    ["it finishes", () => finishedWith("submitted"), {}, async () => undefined],
    ["its step fails", () => ({ outcome: "failed", error: { kind: "agent_error", message: "the page broke" } }), {}, async () => undefined],
    [
      "it gives up after its wait times out",
      asksThenFinishes(),
      {},
      async (stub) => {
        await parked(stub);
        await fireAlarm(stub, "UPDATE waits SET timeout_at = '2026-01-01T00:00:00.000Z'");
      },
    ],
    [
      "its step was lost",
      () => finishedWith("never"),
      { text: undefined },
      async (stub) => {
        await runInDurableObject(stub, (_, state) => {
          state.storage.sql.exec("INSERT INTO run_steps (kind, image_tag, started_at) VALUES ('start', ?, '2026-11-29T10:00:00.000Z')", TAG);
        });
        await fireAlarm(stub, "SELECT 1");
      },
    ],
  ];

  it.each(endings)("is deleted when %s, and only that run's own, under its own user", async (_ending, agent, start, drive) => {
    const runId = crypto.randomUUID();
    const other = await addUser();
    const otherRun = crypto.randomUUID();
    await seed(USER, runId);
    await seed(other, runId);
    await seed(USER, otherRun);
    const browsing: Agent = (body, run, path) => (path.startsWith("/v1/browser-state/") ? {} : agent(body, run, path));
    const { stub, begin } = await runWith(browsing, { browser: true, ...start }, { runId });
    await begin();
    await drive(stub);
    await ended(stub);
    expect(await saved(USER, runId)).toBe(false);
    expect(await saved(other, runId)).toBe(true);
    expect(await saved(USER, otherRun)).toBe(true);
  });

  it("with no bucket bound, is deleted from nowhere, and the run still ends and frees its tag", async () => {
    const runId = crypto.randomUUID();
    await seed(USER, runId);
    const { stub, begin } = await runWith(() => finishedWith("submitted"), { browser: true }, { runId });
    await runInDurableObject(stub, (run: Run) => {
      Object.assign(run, { env: { ...env, FILES: undefined } });
    });
    await begin();
    expect((await finished(stub)).record.state).toBe("finished");
    expect(await saved(USER, runId)).toBe(true);
    expect(await env.DB.prepare("SELECT finished_at FROM agent_runs WHERE run_id = ?").bind(runId).first<{ finished_at: string | null }>()).toMatchObject({ finished_at: expect.any(String) });
  });
});

describe("an image check", () => {
  it("runs in an object of its own that holds no run, and never in a run's", async () => {
    const stub = env.RUN.getByName("image-check-1");
    const fake = fakeContainer(IMAGE_MAP, () => v1Check);
    const check = await runInDurableObject(stub, (run: Run, state) => {
      Object.defineProperty(state, "container", { value: fake.container, configurable: true });
      return run.checkImage(TAG);
    });
    expect(check).toMatchObject({ tag: TAG, ok: true });
    expect(fake.isRunning()).toBe(false);
    // A check has no user: the five names are bound to a run with none.
    const sessionsBinding = fake.calls.find((c) => c[0] === "intercept" && c[1] === "sessions.cos");
    expect(sessionsBinding).toBeDefined();

    const { stub: runStub, begin } = await runWith(() => finishedWith("x"));
    await begin();
    expect(await refusal(runInDurableObject(runStub, (run: Run) => run.checkImage(TAG)))).toContain("a run's own object checks no image");
  });
});

describe("a new run", () => {
  const push = (tag: string, kind: "release" | "rollback") =>
    env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES (?, ?, 1, 'prompts-v1', 'abc', '2026-11-29T00:00:00Z')").bind(tag, `sha256:${tag}`),
      env.DB.prepare("INSERT INTO agent_image_releases (tag, kind, at, by) VALUES (?, ?, '2026-11-29T00:00:00Z', 'https://github.com/o/r/actions/runs/1')").bind(tag, kind),
    ]);

  it("is refused before any image is released", async () => {
    await expect(startAgentRun(env, { userId: USER, type: "proof", text: "x" })).rejects.toThrow(NoImageReleased);
  });

  it("starts on the current tag, and on the previous one after a rollback, with its first message queued", async () => {
    await push("agent-v0.1.0-1", "release");
    await push("agent-v0.1.0-2", "release");
    const first = await startAgentRun(env, { userId: USER, type: "proof", text: "x" });
    expect(first).toMatchObject({ imageTag: "agent-v0.1.0-2", state: "running" });
    await push("agent-v0.1.0-1", "rollback");
    expect((await readCurrentImage(env.DB))?.tag).toBe("agent-v0.1.0-1");
    const second = await startAgentRun(env, { userId: USER, type: "proof", text: "x", waitTimeoutSeconds: 120 });
    expect(second).toMatchObject({ imageTag: "agent-v0.1.0-1", waitTimeoutSeconds: 120 });
    const runs = await env.CHIEF.getByName(USER).runs(USER);
    expect(runs.map((r) => r.imageTag)).toEqual(["agent-v0.1.0-1", "agent-v0.1.0-2"]);
    // The test Worker has no container, so each queued start ends the run
    // at its first step; what matters here is the tag it was recorded on.
    const run = env.RUN.getByName(`${USER}/${first.runId}`);
    const { steps } = await failed(run);
    expect(steps[0]).toMatchObject({ kind: "start", imageTag: "agent-v0.1.0-2", outcome: "failed" });
  });
});
