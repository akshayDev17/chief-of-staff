// A run's waiting records and effect keys on sessions.cos (src/objects/
// waits.ts), through its real `Run` object: what each of the four waiting
// tools opens, with its timeout and defined next step; what is refused; the
// long poll; and an effect key claimed before an outside action and its
// outcome recorded after, never acted on twice.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runObjectName, type RunStart } from "../src/objects/run";
import { HOLD_SECONDS, WAIT_POLICIES } from "../src/objects/waits";
import { addUser } from "./objects-fixture";
import { USER } from "./run-fixture";

beforeEach(() => addUser(USER));

// A run begun with no first message: nothing steps, so the routes are seen
// alone.
async function quietRun(start: Partial<RunStart> = {}) {
  const runId = crypto.randomUUID();
  const stub = env.RUN.getByName(runObjectName(USER, runId));
  await stub.begin({ userId: USER, runId, type: "proof", imageTag: "agent-v0.1.0-1", ...start });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await stub.sessions(
      new Request(`http://sessions.cos${path}`, { method, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }),
    );
    return { status: response.status, body: await response.json<Record<string, unknown>>() };
  };
  const open = (callId: string, name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    call("POST", "/v1/waits", { callId, invocationId: "e-1", name, args, ...extra });
  return { runId, stub, call, open };
}

describe("a waiting record", () => {
  it("gets each tool's own timeout and defined next step, from the shell's policy, never from the model", async () => {
    const { stub, open } = await quietRun({ mail: { from: ["portal.example"] } });
    for (const [callId, name, args] of [
      ["c-ask", "ask_owner", { question: "Notice period?", timeout: 1 }],
      ["c-mail", "await_email", { kind: "link" }],
      ["c-accept", "await_acceptance", { person: "Alex Sample" }],
      ["c-reply", "await_reply", { thread: "t-1" }],
      ["c-reply-2", "await_reply", { thread: "t-1", followed_up: true }],
    ] as const) {
      const opened = await open(callId, name, args);
      expect(opened.status).toBe(200);
    }
    const waits = Object.fromEntries((await stub.waits()).map((w) => [w.callId, w]));
    const seconds = (id: string) => (Date.parse(waits[id]!.timeoutAt) - Date.parse(waits[id]!.openedAt)) / 1000;
    expect([seconds("c-ask"), waits["c-ask"]!.nextStep]).toEqual([WAIT_POLICIES.ask_owner.timeoutSeconds, "stop"]);
    expect([seconds("c-mail"), waits["c-mail"]!.nextStep, waits["c-mail"]!.mail]).toEqual([3600, "ask_owner", { kind: "link", expects: { from: ["portal.example"] } }]);
    expect([seconds("c-accept"), waits["c-accept"]!.nextStep]).toEqual([21 * 86400, "withdraw"]);
    expect([seconds("c-reply"), waits["c-reply"]!.nextStep]).toEqual([7 * 86400, "follow_up"]);
    expect(waits["c-reply-2"]!.nextStep).toBe("close_thread");
    // Listed on the user's Chief, every one.
    expect((await env.CHIEF.getByName(USER).waitingList(USER)).filter((w) => w.callId.startsWith("c-")).map((w) => w.name).sort()).toEqual(
      ["ask_owner", "await_acceptance", "await_email", "await_reply", "await_reply"].sort(),
    );
  });

  it("holds a live container only for ask_owner, for the hold time or the run's shorter timeout", async () => {
    const { open } = await quietRun({ waitTimeoutSeconds: 120, mail: { from: ["example.com"] } });
    // The run gives up after 120 seconds, before the hold would end: the
    // hold ends with it.
    const held = (await open("c-1", "ask_owner", { question: "q" }, { hold: true })).body.wait as Record<string, unknown>;
    expect(held.holdUntil).toBe(held.timeoutAt);
    expect((Date.parse(String(held.holdUntil)) - Date.now()) / 1000).toBeLessThanOrEqual(120);
    expect((await open("c-2", "await_email", { kind: "code" }, { hold: true })).body.wait).toMatchObject({ holdUntil: null });
    const { open: openLong } = await quietRun();
    const long = (await openLong("c-3", "ask_owner", { question: "q" }, { hold: true })).body.wait as Record<string, string>;
    expect(Math.round((Date.parse(long.holdUntil!) - Date.now()) / 1000)).toBeGreaterThanOrEqual(HOLD_SECONDS - 2);
  });

  it("opened again by the same call is the same record; another call under its id is refused", async () => {
    const { open } = await quietRun();
    const first = await open("c-1", "ask_owner", { question: "q" });
    // The step's own reply opens it again, from the model's own arguments,
    // which may hold one the tool did not take: the record is kept as the
    // tool opened it.
    expect(await open("c-1", "ask_owner", { question: "q" })).toEqual(first);
    expect(await open("c-1", "ask_owner", { question: "q", reason: "the form asks" })).toEqual(first);
    expect((await open("c-1", "await_reply", { thread: "t" })).status).toBe(409);
    expect((await open("c-1", "ask_owner", { question: "q" }, { invocationId: "e-2" })).status).toBe(409);
  });

  it("refuses what is no waiting call: another tool, a bad body, mail a run does not expect, a finished run", async () => {
    const { stub, call, open } = await quietRun();
    expect(await open("c-1", "book_a_flight")).toMatchObject({ status: 400, body: { error: expect.stringContaining("is not one of the waiting tools") } });
    expect(await call("POST", "/v1/waits", "not json")).toMatchObject({ status: 400, body: { error: "the body must be JSON" } });
    expect((await call("POST", "/v1/waits", { callId: "c/2", invocationId: "e", name: "ask_owner", args: {} })).status).toBe(400);
    expect((await call("POST", "/v1/waits", { callId: "c-2", invocationId: "e", name: "ask_owner", args: [] })).status).toBe(400);
    expect((await open("c-3", "ask_owner", { question: "x".repeat(20_000) })).status).toBe(400);
    expect(await open("c-4", "await_email", { kind: "code" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("this run expects no mail") } });
    expect(await open("c-5", "await_email", { kind: "fax" })).toMatchObject({ status: 400 });
    expect((await call("GET", "/v1/waits")).status).toBe(405);
    await stub.finish();
    expect(await open("c-6", "ask_owner", { question: "q" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("has finished") } });
  });
});

describe("a long poll", () => {
  it("answers at once for a record that holds no container, and 404 for none", async () => {
    const { call, open } = await quietRun();
    await open("c-1", "ask_owner", { question: "q" });
    expect(await call("GET", "/v1/waits/c-1?waitSeconds=20")).toEqual({ status: 200, body: { closed: false, holding: false } });
    expect((await call("GET", "/v1/waits/nope")).status).toBe(404);
    expect((await call("GET", "/v1/waits/c-1?waitSeconds=-1")).status).toBe(400);
  });

  it("is held while the container is, and says the hold still lasts when nothing came in its time", async () => {
    const { call, open } = await quietRun();
    await open("c-1", "ask_owner", { question: "q" }, { hold: true });
    const started = Date.now();
    expect(await call("GET", "/v1/waits/c-1?waitSeconds=0.2")).toEqual({ status: 200, body: { closed: false, holding: true } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it("answers with the result the moment the record closes, and marks it delivered live", async () => {
    const { stub, call, open } = await quietRun();
    await open("c-1", "ask_owner", { question: "q" }, { hold: true });
    const poll = call("GET", "/v1/waits/c-1?waitSeconds=20");
    await new Promise((r) => setTimeout(r, 30));
    await stub.answer("c-1", { status: "answered", answer: "yes" }, "reply");
    expect(await poll).toEqual({ status: 200, body: { closed: true, result: { status: "answered", answer: "yes" } } });
    expect((await stub.waits())[0]).toMatchObject({ deliveredBy: "live" });
    // The same poll again (a retried request) gets the same result.
    expect((await call("GET", "/v1/waits/c-1")).body).toEqual({ closed: true, result: { status: "answered", answer: "yes" } });
  });
});

describe("an effect key", () => {
  it("is claimed once before acting; claimed again it says unconfirmed until its outcome is recorded, then the outcome", async () => {
    const { stub, call } = await quietRun();
    expect(await call("POST", "/v1/effects/send:invite:alex")).toEqual({ status: 200, body: { state: "new" } });
    expect(await call("POST", "/v1/effects/send:invite:alex")).toMatchObject({ status: 200, body: { state: "unconfirmed", startedAt: expect.any(String) } });
    expect(await call("PUT", "/v1/effects/send:invite:alex", { outcome: { status: "sent", id: "m-1" } })).toEqual({ status: 200, body: { state: "done", outcome: { status: "sent", id: "m-1" } } });
    expect(await call("POST", "/v1/effects/send:invite:alex")).toEqual({ status: 200, body: { state: "done", outcome: { status: "sent", id: "m-1" } } });
    // The same outcome again is a retried request; another is refused.
    expect((await call("PUT", "/v1/effects/send:invite:alex", { outcome: { status: "sent", id: "m-1" } })).status).toBe(200);
    expect((await call("PUT", "/v1/effects/send:invite:alex", { outcome: { status: "failed" } })).status).toBe(409);
    expect(await stub.effects()).toMatchObject([{ key: "send:invite:alex", outcome: { status: "sent", id: "m-1" }, doneAt: expect.any(String) }]);
  });

  it("refuses an outcome never claimed, a key of other characters, and a body with no outcome", async () => {
    const { call } = await quietRun();
    expect((await call("PUT", "/v1/effects/never", { outcome: 1 })).status).toBe(404);
    expect((await call("POST", `/v1/effects/${encodeURIComponent("a key")}`)).status).toBe(400);
    await call("POST", "/v1/effects/k");
    expect((await call("PUT", "/v1/effects/k", { nothing: true })).status).toBe(400);
    expect((await call("DELETE", "/v1/effects/k")).status).toBe(405);
  });
});
