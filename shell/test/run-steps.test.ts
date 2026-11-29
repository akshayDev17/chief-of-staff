// A run's steps in its container, through the real `Run` object with a
// stand-in for Cloudflare's container API: the container starts on the tag
// the run's record holds, the image's prompt label is recorded, the run
// parks on a waiting call and finishes when answered, and the container is
// stopped after every step. A new run starts on the current tag, so pointing
// new runs back at the previous tag (an image rollback) reaches it.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { readCurrentImage } from "../src/agent/images";
import { NoImageReleased, startAgentRun } from "../src/agent/start-run";
import { runObjectName, type Run, type RunStart } from "../src/objects/run";
import v1Finished from "../../testdata/seam/v1/run-finished.reply.json";
import v1Waiting from "../../testdata/seam/v1/run-waiting.reply.json";
import v1Failed from "../../testdata/seam/v1/run-failed.reply.json";
import v1Check from "../../testdata/seam/v1/check.reply.json";
import { fakeContainer, IMAGE_MAP } from "./fake-container";
import { refusal } from "./objects-fixture";

const USER = "6f1c2a7e-0d4b-4f6e-9a51-3b2c1d0e9f87";
const TAG = "agent-v0.1.0-1";

// A step's container is metered in a container_runs row, which names a
// users-table user (src/meter/container-runs.ts).
beforeEach(async () => {
  await env.DB.prepare("INSERT INTO users (id, access_subject, email, created_at) VALUES (?, 'run-steps-sub', 'run-steps@example.com', '2026-11-01T00:00:00Z')").bind(USER).run();
});

// A Run object holding a running run on `tag`, with the stand-in container
// as its own; `answers` are the image's replies to its steps, in order.
async function runWith(answers: unknown[], tag = TAG) {
  const runId = crypto.randomUUID();
  const stub = env.RUN.getByName(runObjectName(USER, runId));
  const start: RunStart = { userId: USER, runId, type: "proof", imageTag: tag };
  await stub.begin(start);
  const fake = fakeContainer(IMAGE_MAP, () => {
    const next = answers.shift();
    return { ...(next as object), image: tag };
  });
  const inObject = <R>(fn: (run: Run) => Promise<R>) =>
    runInDurableObject(stub, (run: Run, state) => {
      Object.defineProperty(state, "container", { value: fake.container, configurable: true });
      return fn(run);
    });
  return { runId, stub, fake, inObject };
}

const resumeOf = (w: typeof v1Waiting.waiting) => ({ resume: { invocationId: w.invocation_id, callId: w.call_id, name: w.name, response: { answer: "one month" } } });

describe("a run's step", () => {
  it("runs in a container on the run's own tag, records the prompt label, finishes the run and stops the container", async () => {
    const { stub, fake, inObject } = await runWith([v1Finished]);
    const reply = await inObject((run) => run.step({ start: { text: "Which fact?" } }));
    expect(reply).toMatchObject({ outcome: "finished", text: "Used SQL daily for 4 years", image: TAG });
    expect(fake.calls.find((c) => c[0] === "start")![1]).toMatchObject({ image: IMAGE_MAP[TAG], instance: "basic", enableInternet: false });
    expect(fake.isRunning()).toBe(false);
    expect(await stub.record()).toMatchObject({ state: "finished", imageTag: TAG, promptVersion: "prompts-v1" });
    expect((await stub.moves()).map((m) => m.to)).toEqual(["running", "finished"]);
  });

  it("parks on a waiting call, and a resume in a fresh container continues on the same tag", async () => {
    const { stub, fake, inObject } = await runWith([v1Waiting, v1Finished], "agent-v0.1.0-2");
    expect(await inObject((run) => run.step({ start: { text: "x" } }))).toMatchObject({ outcome: "waiting" });
    expect(await stub.record()).toMatchObject({ state: "parked" });
    expect(fake.isRunning()).toBe(false);
    expect(await refusal(inObject((run) => run.step({ start: { text: "again" } })))).toContain("a start goes to a running run");

    expect(await inObject((run) => run.step(resumeOf(v1Waiting.waiting)))).toMatchObject({ outcome: "finished" });
    const starts = fake.calls.filter((c) => c[0] === "start").map((c) => (c[1] as { image: string }).image);
    expect(starts).toEqual([IMAGE_MAP["agent-v0.1.0-2"], IMAGE_MAP["agent-v0.1.0-2"]]);
    const sent = fake.calls.filter((c) => c[0] === "post").map((c) => c[3] as Record<string, unknown>);
    expect(sent[1]).toMatchObject({ resume: { call_id: v1Waiting.waiting.call_id, invocation_id: v1Waiting.waiting.invocation_id, response: { answer: "one month" } } });
    expect((await stub.moves()).map((m) => m.to)).toEqual(["running", "parked", "running", "finished"]);
  });

  it("leaves a failed step's run as it was, for its caller, with the container stopped", async () => {
    const { stub, fake, inObject } = await runWith([v1Failed]);
    expect(await inObject((run) => run.step({ start: { text: "x" } }))).toMatchObject({ outcome: "failed", error: { kind: "model_refused" } });
    expect(await stub.record()).toMatchObject({ state: "running", promptVersion: "prompts-v1" });
    expect(fake.isRunning()).toBe(false);
  });

  it("parks a run again when its resume fails or the image's reply is not in the seam, so the same resume can be sent again", async () => {
    const { stub, fake, inObject } = await runWith([v1Waiting, v1Failed, { ...v1Finished, outcome: "lost" }, v1Finished]);
    await inObject((run) => run.step({ start: { text: "x" } }));
    const resume = resumeOf(v1Waiting.waiting);

    expect(await inObject((run) => run.step(resume))).toMatchObject({ outcome: "failed", error: { kind: "model_refused" } });
    expect(await stub.record()).toMatchObject({ state: "parked" });
    expect(fake.isRunning()).toBe(false);

    expect(await refusal(inObject((run) => run.step(resume)))).toContain("no such outcome lost");
    expect(await stub.record()).toMatchObject({ state: "parked" });
    expect(fake.isRunning()).toBe(false);

    expect(await inObject((run) => run.step(resume))).toMatchObject({ outcome: "finished" });
    expect((await stub.moves()).map((m) => m.to)).toEqual(["running", "parked", "running", "parked", "running", "parked", "running", "finished"]);
  });

  it("is refused for a tag not in this Worker version's image map, recording nothing", async () => {
    const { stub, fake, inObject } = await runWith([v1Finished], "agent-v0.0.9-1");
    expect(await refusal(inObject((run) => run.step({ start: { text: "x" } })))).toContain("not in this Worker version's image map");
    expect(fake.calls).toEqual([]);
    expect(await stub.record()).toMatchObject({ state: "running", promptVersion: null });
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

    const { inObject } = await runWith([]);
    expect(await refusal(inObject((run) => run.checkImage(TAG)))).toContain("a run's own object checks no image");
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

  it("starts on the current tag, and on the previous one after a rollback", async () => {
    await push("agent-v0.1.0-1", "release");
    await push("agent-v0.1.0-2", "release");
    // The test Worker's image map is empty, so the step itself is refused;
    // what matters here is the tag the run was recorded on.
    await refusal(startAgentRun(env, { userId: USER, type: "proof", text: "x" }));
    await push("agent-v0.1.0-1", "rollback");
    expect((await readCurrentImage(env.DB))?.tag).toBe("agent-v0.1.0-1");
    await refusal(startAgentRun(env, { userId: USER, type: "proof", text: "x" }));
    const runs = await env.CHIEF.getByName(USER).runs(USER);
    expect(runs.map((r) => r.imageTag)).toEqual(["agent-v0.1.0-1", "agent-v0.1.0-2"]);
  });
});
