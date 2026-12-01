// Runs driven through their real `Run` object, its alarm taking every step,
// with a stand-in for Cloudflare's container API (fake-container.ts) whose
// image is `agent`: given each /v1/run body, it replies as the image would,
// and may call the run's sessions.cos on the way, as the image's waiting
// tools do (agent/cos_agent/waits.py). A browser run's save and restore of
// its state reach `agent` too, named by their path.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { isOver, runObjectName, type Run, type RunRecord, type RunStart, type RunStepRecord } from "../src/objects/run";
import { fakeContainer, IMAGE_MAP } from "./fake-container";

export const USER = "6f1c2a7e-0d4b-4f6e-9a51-3b2c1d0e9f87";
export const TAG = "agent-v0.1.0-1";

export type Agent = (body: Record<string, unknown>, run: Run, path: string) => unknown | Promise<unknown>;

// The image's reply fields every reply carries.
export const said = { seam: 1, prompts: "prompts-v1" };

export async function runWith(agent: Agent, start: Partial<RunStart> = {}, opts: { userId?: string; runId?: string; tag?: string; container?: Parameters<typeof fakeContainer>[2] } = {}) {
  const userId = opts.userId ?? USER;
  const tag = opts.tag ?? start.imageTag ?? TAG;
  const runId = opts.runId ?? crypto.randomUUID();
  const stub = env.RUN.getByName(runObjectName(userId, runId));
  let instance: Run | undefined;
  const fake = fakeContainer(IMAGE_MAP, async (path, body) => ({ ...said, ...((await agent(body as Record<string, unknown>, instance!, path)) as object), image: tag }), opts.container);
  // The container is attached before the run begins: its alarm takes the
  // first step at once.
  await runInDurableObject(stub, (run: Run, state) => {
    Object.defineProperty(state, "container", { value: fake.container, configurable: true });
    instance = run;
  });
  const begin = () => stub.begin({ userId, runId, type: "proof", imageTag: tag, text: "Which fact?", ...start });
  return { runId, stub, fake, begin };
}

// Waits until the run's record and steps say it is done with what it was
// doing: `done` holds, and no step is still in its container.
export async function settle(stub: DurableObjectStub<Run>, done: (record: RunRecord, steps: RunStepRecord[]) => boolean, ms = 4000): Promise<{ record: RunRecord; steps: RunStepRecord[] }> {
  const deadline = Date.now() + ms;
  for (;;) {
    const record = (await stub.record())!;
    const steps = await stub.steps();
    if (done(record, steps) && steps.every((s) => s.endedAt !== null)) return { record, steps };
    if (Date.now() > deadline) throw new Error(`the run did not settle: ${JSON.stringify({ record, steps })}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

// Waits until step `n` runs on in its container, accepted by a seam 2 image.
export async function stepRunning(stub: DurableObjectStub<Run>, n = 1, ms = 4000): Promise<RunStepRecord[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const steps = await stub.steps();
    const step = steps[n - 1];
    if (step && step.seam !== null && step.endedAt === null && steps.length === n) return steps;
    if (Date.now() > deadline) throw new Error(`step ${n} is not running: ${JSON.stringify(steps)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

// Waits until the run's Chrome can be shown: its step accepted, in its container.
export async function viewOpen(stub: DurableObjectStub<Run>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while ((await stub.viewNow()) !== "open") {
    if (Date.now() > deadline) throw new Error(`the run's browser is not open: ${JSON.stringify(await stub.steps())}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

// A seam 2 image that holds its answer to /v1/run until `accept()`: its
// container has started, and the step is not accepted yet.
export function acceptsLater(): { agent: Agent; accept: () => void } {
  let accepted = false;
  const agent: Agent = async (body, _run, path) => {
    if (path !== "/v1/run") return {};
    while (!accepted) await new Promise((r) => setTimeout(r, 5));
    return { seam: 2, outcome: "accepted", step: body.step };
  };
  return { agent, accept: () => void (accepted = true) };
}

export const parked = (stub: DurableObjectStub<Run>, steps = 1) => settle(stub, (r, s) => r.state === "parked" && s.length >= steps);
export const finished = (stub: DurableObjectStub<Run>) => settle(stub, (r) => r.state === "finished");
// The run ended because a step failed.
export const failed = (stub: DurableObjectStub<Run>) => settle(stub, (r) => r.state === "failed");
// The run ended, either way.
export const ended = (stub: DurableObjectStub<Run>) => settle(stub, (r) => isOver(r.state));

// What the image's tools send to sessions.cos.
const call = async (run: Run, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await run.sessions(
    new Request(`http://sessions.cos${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }),
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
};

export const openWaitIn = (run: Run, wait: { callId: string; invocationId?: string; name: string; args: Record<string, unknown>; hold?: boolean }) =>
  call(run, "POST", "/v1/waits", { invocationId: "e-1", ...wait });

export const pollWaitIn = (run: Run, callId: string, waitSeconds = 0) => call(run, "GET", `/v1/waits/${encodeURIComponent(callId)}?waitSeconds=${waitSeconds}`);

// Seam 2's step routes (src/objects/steps.ts), as the image sends them.
export const holdIn = (run: Run, step: number, waitSeconds = 0) => call(run, "GET", `/v1/steps/${step}/hold?waitSeconds=${waitSeconds}`);
export const replyIn = (run: Run, step: number, reply: unknown) => call(run, "POST", `/v1/steps/${step}/reply`, reply);
export const settingsIn = (run: Run, waitSeconds = 0) => call(run, "GET", `/v1/browser/settings?waitSeconds=${waitSeconds}`);

export const effectIn = (run: Run, key: string, outcome?: unknown) =>
  outcome === undefined ? call(run, "POST", `/v1/effects/${encodeURIComponent(key)}`) : call(run, "PUT", `/v1/effects/${encodeURIComponent(key)}`, { outcome });

// A reply that the run stops on `name`'s call.
export const waiting = (callId: string, name = "ask_owner", args: Record<string, unknown> = { question: "Notice period?" }) => ({
  outcome: "waiting",
  waiting: { invocation_id: "e-1", call_id: callId, name, args },
});

export const finishedWith = (text: string) => ({ outcome: "finished", text });

// Runs the object's alarm now, as if its time had come: moves the given
// times to the past first (a wait's timeout, a delivery's retry).
export async function fireAlarm(stub: DurableObjectStub<Run>, sql?: string): Promise<boolean> {
  if (sql) {
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(sql);
    });
    await runInDurableObject(stub, (_, state) => state.storage.setAlarm(Date.now()));
  }
  return runDurableObjectAlarm(stub);
}
