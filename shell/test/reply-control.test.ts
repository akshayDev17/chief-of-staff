// Admin · Runs, M3's reply control (src/objects/reply-control.ts), through
// the Worker with Access: the signed-in user's app mail address, starting
// proof runs, a parked run's question answered once and a second answer
// changing nothing, the run's record (its waits, its steps and their image
// tags, its model calls), and the refusals.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { endOtherImageRuns, SANDBOX_RUN_ENDED } from "../src/agent/sandbox-runs";
import { containerMemory, containerStart, EMAIL_START_TEXT, PROOF_TYPES } from "../src/objects/reply-control";
import { RUN_STEPS, type RunStepRecord } from "../src/objects/run";
import { ENV, generateKey, serveCerts, signToken, type TestKey } from "./access-fixture";
import { addUser } from "./objects-fixture";
import { failed, finished, finishedWith, openWaitIn, parked, runWith, TAG, waiting, type Agent } from "./run-fixture";
import { userFor } from "./test-plugin";

const BASE = "https://shell.test/chief-of-staff/admin/runs";
let key: TestKey;
let userId: string;

beforeAll(async () => {
  key = await generateKey("kid-reply-control");
});
beforeEach(async () => {
  userId = (await userFor("test-sub")).id;
});
afterEach(() => vi.restoreAllMocks());

const send = async (url: string, init: RequestInit = {}, token = true): Promise<Response> => {
  serveCerts(() => [key]);
  const headers = new Headers(init.headers);
  if (token) headers.set("cf-access-jwt-assertion", await signToken(key));
  return worker.fetch(new Request(url, { ...init, headers, redirect: "manual" }), { ...env, ...ENV });
};
const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  send(BASE, { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://shell.test", ...headers } });

const release = (tag = TAG) =>
  env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES (?, ?, 1, 'prompts-v1', 'abc', '2026-11-29T00:00:00Z')").bind(tag, `sha256:${tag}`),
    env.DB.prepare("INSERT INTO agent_image_releases (tag, kind, at, by) VALUES (?, 'release', '2026-11-29T00:00:00Z', 'https://github.com/o/r/actions/runs/1')").bind(tag),
  ]);

// A run of the signed-in user started through their Chief, with the stand-in
// container attached to its object before its alarm takes the first step.
async function startedRun(agent: Agent, type: string = PROOF_TYPES.ask) {
  const runId = crypto.randomUUID();
  const { stub } = await runWith(agent, {}, { userId, runId });
  const uuid = vi.spyOn(crypto, "randomUUID").mockReturnValue(runId as ReturnType<typeof crypto.randomUUID>);
  await env.CHIEF.getByName(userId).startRun({ userId, type, imageTag: TAG, text: "A form asks: \"Notice period?\" Facts: \"Speaks French\"." });
  uuid.mockRestore();
  return { runId, stub };
}

const asks: Agent = async (body, run) => {
  if (body.start) {
    await openWaitIn(run, { callId: "adk-q", name: "ask_owner", args: { question: "Notice period?" } });
    return waiting("adk-q");
  }
  return finishedWith(String((body.resume as { response: { answer: string } }).response.answer));
};

describe("the reply control", () => {
  it("opens on a page that says what it does, with the proof runs to start and no runs yet", async () => {
    const response = await send(BASE);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<title>Runs · Admin · Chief of staff</title>");
    expect(html).toContain(`<div class="title-row"><h1>Admin</h1><nav class="subtabs" aria-label="Admin"><span class="on" aria-current="page">Runs</span><a href="/chief-of-staff/admin/users">Users</a><a href="/chief-of-staff/admin/nodemaven">NodeMaven</a></nav></div>`);
    expect(html).toContain("@view-transition { navigation: auto; }");
    expect(html).toContain("Start a proof run");
    expect(html).toContain("Hold the container open for my answer for 10 minutes first");
    expect(html).toContain("A run that waits for an email needs your app mail address first");
    expect(html).toContain("<h2>Your runs</h2><p class=\"small muted\">None yet.</p>");
  });

  it("keeps the signed-in user's app mail address, one user's only", async () => {
    expect((await post({ action: "add-address", address: "Cos@App.example" })).status).toBe(303);
    let html = await (await send(BASE)).text();
    expect(html).toContain("cos@app.example");
    expect(html).toContain("Waits for an email");
    const other = await addUser();
    await env.DB.prepare("INSERT INTO app_mail_addresses (address, user_id, added_at) VALUES ('taken@app.example', ?, '2026-11-29T00:00:00Z')").bind(other).run();
    const taken = await post({ action: "add-address", address: "taken@app.example" });
    expect(taken.status).toBe(400);
    expect(await taken.text()).toContain("That address delivers to another user.");
    expect((await post({ action: "add-address", address: "not an address" })).status).toBe(400);
    expect((await post({ action: "remove-address", address: "cos@app.example" })).status).toBe(303);
    html = await (await send(BASE)).text();
    expect(html).not.toContain("cos@app.example");
    expect(await env.DB.prepare("SELECT user_id FROM app_mail_addresses WHERE address = 'taken@app.example'").first()).toEqual({ user_id: other });
  });

  it("says so when no image is released, and starts nothing", async () => {
    const refused = await post({ action: "start", kind: "ask", question: "Notice period?", facts: "Speaks French" });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("No agent image is released yet, so no run can start.");
    expect(await env.CHIEF.getByName(userId).runs(userId)).toEqual([]);
  });

  it("starts each proof run on the current tag with what the form says, and shows a run whose first step failed", async () => {
    await release();
    const ask = await post({ action: "start", kind: "hot", question: "Notice period?", facts: "Used SQL daily for 4 years\nSpeaks French", timeout: "2" });
    expect(ask.status).toBe(303);
    const location = ask.headers.get("location")!;
    expect(location).toMatch(/\?run=[0-9a-f-]{36}&said=started$/);
    const runId = new URL(location).searchParams.get("run")!;
    const run = env.RUN.getByName(`${userId}/${runId}`);
    expect(await run.record()).toMatchObject({ type: PROOF_TYPES.hot, imageTag: TAG, waitTimeoutSeconds: 120 });
    // The test Worker has no container: the first step fails and the run ends.
    await failed(run);
    const page = await (await send(location)).text();
    expect(page).toContain("Failed: its last step failed: AgentNotReady: this object has no container attached.");
    expect(page).toContain("Asks you, holding the container");

    await post({ action: "add-address", address: "cos@app.example" });
    const email = await post({ action: "start", kind: "email", from: "Owner@Example.com example.org", subject: "test code" });
    expect(email.status).toBe(303);
    const emailRun = env.RUN.getByName(`${userId}/${new URL(email.headers.get("location")!).searchParams.get("run")}`);
    expect(await emailRun.record()).toMatchObject({ type: PROOF_TYPES.email, mail: { from: ["owner@example.com", "example.org"], subject: "test code" } });
    expect((await emailRun.steps())[0] ?? { kind: "start" }).toMatchObject({ kind: "start" });
    const startText = await runInDurableObject(emailRun, (_, state) => state.storage.sql.exec<{ start_text: string }>("SELECT start_text FROM run").one().start_text);
    expect(startText).toBe(EMAIL_START_TEXT);
  });

  it("refuses a proof run the form cannot make", async () => {
    await release();
    for (const [fields, words] of [
      [{ kind: "ask", question: "" }, "The question is 1 to 300 characters."],
      [{ kind: "ask", question: "q", timeout: "0" }, "Give up after a whole number of minutes"],
      [{ kind: "email", from: "owner@example.com" }, "Add your app mail address first"],
      [{ kind: "fax" }, "Choose a kind of proof run."],
    ] as const) {
      const response = await post({ action: "start", ...fields });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain(words);
    }
    await post({ action: "add-address", address: "cos@app.example" });
    expect(await (await post({ action: "start", kind: "email", from: "nobody" })).text()).toContain("The senders: &quot;nobody&quot; is not an email address or a domain.");
  });

  it("answers a parked run's question once: it resumes in a new container on its own tag and finishes; the same answer again changes nothing", async () => {
    const { runId, stub } = await startedRun(asks);
    await parked(stub);
    const runPage = `${BASE}?run=${runId}`;
    let html = await (await send(runPage)).text();
    expect(html).toContain("<h2>It asks you</h2>");
    expect(html).toContain("Your answer to “Notice period?”");
    expect(html).toContain("If no answer comes by");
    expect(html).toContain("the run stops, unanswered");
    expect(html).toContain("It resumes on this tag whatever tag new runs start on.");
    expect(html).not.toContain('http-equiv="refresh"');
    const home = await (await send(BASE)).text();
    expect(home).toContain("asks: “Notice period?”");

    const answered = await post({ action: "answer", run: runId, call: "adk-q", answer: "one month" });
    expect(answered.headers.get("location")).toBe(`https://shell.test/chief-of-staff/admin/runs?run=${runId}&said=answered`);
    await finished(stub);
    html = await (await send(answered.headers.get("location")!)).text();
    expect(html).toContain("Finished, saying: “one month”.");
    expect(html).toContain("answered; delivered in a new container");
    expect(html).toContain(`1. start</td><td data-l="Image tag" class="mono nowrap">${TAG}`);
    expect(html).toContain(`2. resume <span class="mono">adk-q</span></td><td data-l="Image tag" class="mono nowrap">${TAG}`);
    // A finished run's page no longer says the answer is on its way.
    expect(html).not.toContain("this page refreshes until it does");

    const again = await post({ action: "answer", run: runId, call: "adk-q", answer: "one month" });
    expect(again.headers.get("location")).toContain("said=already");
    expect(await (await send(again.headers.get("location")!)).text()).toContain("That question was already answered, so this answer changed nothing.");
    expect(await stub.steps()).toHaveLength(2);
  });

  it("says plainly that a parked run was ended by a sandbox redeploy whose Worker cannot continue it, and asks nothing more", async () => {
    const { runId, stub } = await startedRun(asks);
    await parked(stub);
    // The next sandbox deploy points new runs at its own image.
    await release("agent-v0.1.0-2");
    const swept = await endOtherImageRuns(env.DB, (run) => stub.abandon(run, SANDBOX_RUN_ENDED));
    expect(swept).toEqual({ ended: [runId], failed: [] });
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).toContain("Ended: the sandbox was redeployed with an agent that can&#39;t continue this run.");
    expect(html).not.toContain("<h2>It asks you</h2>");
    expect(html).toContain("ended: the run finished before it was answered");
    expect(html).not.toContain("It resumes on this tag");
  });

  it("asks nothing for a run that finished with its question still open, and an answer to it changes nothing", async () => {
    const { runId, stub } = await startedRun(async (_body, run) => {
      await openWaitIn(run, { callId: "adk-q", name: "ask_owner", args: { question: "Notice period?" } });
      return { outcome: "failed", error: { kind: "agent_error", message: "the reply was lost" } };
    });
    await failed(stub);
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).not.toContain("<h2>It asks you</h2>");
    expect(html).not.toContain("Deliver again");
    expect(html).toContain("ended: the run finished before it was answered");
    const late = await post({ action: "answer", run: runId, call: "adk-q", answer: "one month" });
    expect(late.status).toBe(303);
    expect(late.headers.get("location")).toContain("said=ended");
    const latePage = await (await send(late.headers.get("location")!)).text();
    expect(latePage).toContain("The run finished before this was answered, so the answer changed nothing.");
    expect(latePage).not.toContain("already answered");
    expect((await stub.waits())[0]).toMatchObject({ state: "ended", result: { status: "run_finished" } });
  });

  it("shows an answer the run finished before taking as never delivered, with no Deliver again and none due", async () => {
    const { runId, stub } = await startedRun(async (_body, run) => {
      await openWaitIn(run, { callId: "adk-q", name: "ask_owner", args: { question: "Notice period?" } });
      await run.answer("adk-q", { status: "answered", answer: "one month" }, "reply");
      return { outcome: "failed", error: { kind: "agent_error", message: "the reply was lost" } };
    });
    await failed(stub);
    expect((await stub.waits())[0]).toMatchObject({ state: "answered", deliveredAt: null, nextDeliveryAt: null });
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).toContain("answered; never delivered: the run finished first");
    expect(html).not.toContain("delivery due");
    expect(html).not.toContain("Deliver again");
    const again = await post({ action: "deliver-again", run: runId, call: "adk-q" });
    expect(again.status).toBe(400);
    expect((await stub.waits())[0]!.nextDeliveryAt).toBeNull();
  });

  // T119: models.cos's reply when every model the task has saved is blocked
  // by the user's OpenRouter settings, as the image reports the step's failure.
  const BLOCKED = "models_blocked: Both models for Matching questions are blocked by your OpenRouter settings. Choose another model for it on Models › Setup › Model for each task (/chief-of-staff/models/setup/tasks).";
  const notice = `Both models for Matching questions are blocked by your OpenRouter settings. <a href="/chief-of-staff/models/setup/tasks#task-match">Choose another</a>`;

  it("says a step failed because both of its task's models are blocked, with Choose another, and does not deliver it again by itself", async () => {
    const { runId, stub } = await startedRun(async (body, run) => {
      if (body.start) {
        await openWaitIn(run, { callId: "adk-q", name: "ask_owner", args: { question: "Notice period?" } });
        return waiting("adk-q");
      }
      return { outcome: "failed", error: { kind: "model_refused", message: BLOCKED } };
    });
    await parked(stub);
    await post({ action: "answer", run: runId, call: "adk-q", answer: "one month" });
    await parked(stub, 2);
    // Failed at once: no delivery is due by itself, only Deliver again.
    expect((await stub.waits())[0]).toMatchObject({ failedDeliveries: 1, nextDeliveryAt: null, deliveredAt: null });
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).toContain(`<div class="banner warn" role="alert">${notice}</div>`);
    expect(html).not.toContain("result failed 1 times");
    expect(html).toContain("Deliver again");
  });

  it("keeps another wait's own delivery failure shown beside a blocked step's notice", async () => {
    const { runId, stub } = await startedRun(async (body, run) => {
      if (body.start) {
        await openWaitIn(run, { callId: "adk-q", name: "ask_owner", args: { question: "Notice period?" } });
        await openWaitIn(run, { callId: "adk-q2", name: "ask_owner", args: { question: "Start date?" } });
        return waiting("adk-q");
      }
      return { outcome: "failed", error: { kind: "model_refused", message: BLOCKED } };
    });
    await parked(stub);
    await post({ action: "answer", run: runId, call: "adk-q", answer: "one month" });
    await parked(stub, 2);
    await runInDurableObject(env.RUN.getByName(`${userId}/${runId}`), async (run, state) => {
      await run.answer("adk-q2", { status: "answered", answer: "Monday" }, "reply");
      state.storage.sql.exec("UPDATE waits SET failed_deliveries = 3, last_error = 'agent_error: the reply was lost', next_delivery_at = NULL, delivered_at = NULL WHERE call_id = 'adk-q2'");
    });
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).toContain(`<div class="banner warn" role="alert">${notice}</div>`);
    expect(html).toContain("Delivering ask_owner's result failed 3 times: agent_error: the reply was lost");
    expect(html).not.toContain("result failed 1 times");
    expect(html.match(/Deliver again/g)).toHaveLength(2);
  });

  it("says a run's first step failed because both of its task's models are blocked, with Choose another", async () => {
    const { runId, stub } = await startedRun(async () => ({ outcome: "failed", error: { kind: "model_refused", message: BLOCKED } }));
    await failed(stub);
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).toContain(`<div class="banner warn" role="alert">${notice}</div>`);
    expect(html).not.toContain("Finished, its last step failed");
    // It reads failed, not finished: in its moves, and in the runs list.
    expect(html).toMatch(/: – → running<br>[^<]*: running → failed<\/p>/);
    expect(html).not.toContain("→ finished");
    const list = await (await send(BASE)).text();
    expect(list).toContain(`<td data-l="State">failed</td>`);
  });

  it("gives a blocked step's Detail models.cos's code and the notice alone, whatever the image's model client wrapped them in", async () => {
    // As an image before agent-side unwrapping reports it, with the code an
    // older shell answered the left-out case with.
    const wrapped = "litellm.APIError: APIError: OpenAIException - no_model: Both models for Matching questions are blocked by your OpenRouter settings: choose another on Models › Setup › Model for each task (/chief-of-staff/models/setup/tasks)";
    const detail = `<td data-l="Detail">models_blocked: Both models for Matching questions are blocked by your OpenRouter settings.</td>`;
    const first = await startedRun(async () => ({ outcome: "failed", error: { kind: "model_refused", message: wrapped } }));
    await failed(first.stub);
    expect(await (await send(`${BASE}?run=${first.runId}`)).text()).toContain(detail);
    // A delivery that fails so says the same, and its wait's last error too.
    const { runId, stub } = await startedRun(async (body, run) => {
      if (body.start) {
        await openWaitIn(run, { callId: "adk-q", name: "ask_owner", args: { question: "Notice period?" } });
        return waiting("adk-q");
      }
      return { outcome: "failed", error: { kind: "model_refused", message: BLOCKED } };
    });
    await parked(stub);
    await post({ action: "answer", run: runId, call: "adk-q", answer: "one month" });
    await parked(stub, 2);
    expect(await (await send(`${BASE}?run=${runId}`)).text()).toContain(detail);
    expect((await stub.waits())[0]!.lastError).toBe("models_blocked: Both models for Matching questions are blocked by your OpenRouter settings.");
  });

  it("refreshes a run's page while a step is under way", async () => {
    let release_: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release_ = resolve));
    const { runId, stub } = await startedRun(async () => {
      await held;
      return finishedWith("done");
    });
    expect(await (await send(`${BASE}?run=${runId}`)).text()).toContain('http-equiv="refresh"');
    release_();
    await finished(stub);
    expect(await (await send(`${BASE}?run=${runId}`)).text()).not.toContain('http-equiv="refresh"');
  });

  it("shows each step's container start time and memory, and says where they come from", async () => {
    const { runId, stub } = await startedRun(asks);
    await parked(stub);
    // The start time is the Worker's own timing; set it to a known figure.
    await runInDurableObject(stub, (_run, state) => state.storage.sql.exec("UPDATE run_steps SET ready_ms = 2400"));
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).toContain('<td data-l="Container start" class="nowrap">2.4 s</td><td data-l="Memory" class="nowrap">1 GiB <span class="muted">(basic)</span></td>');
    expect(html).toContain("<th>Container start</th><th>Memory</th>");
    expect(html).toContain("Container start: from the start request to the image's first answer, timed by the Worker.");
    expect(html).toContain("Memory: the instance type the step asked for, at Cloudflare's published size. Cloudflare's container API reports neither to the Worker.");
  });

  it("shows the run object's storage version against the code's, so a release's new step shows as the version moving up one", async () => {
    const { runId, stub } = await startedRun(asks);
    await parked(stub);
    const last = RUN_STEPS.length;
    const applied = (await stub.storageSteps()).at(-1)!;
    expect(await (await send(`${BASE}?run=${runId}`)).text()).toContain(`Storage step ${last} of ${last}, the last applied at ${applied.appliedAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")}.`);
    // One step behind, as a run parked before the release is until it wakes.
    const row = await runInDurableObject(stub, (_run, state) => {
      const kept = state.storage.sql.exec<{ name: string; applied_at: string }>("SELECT name, applied_at FROM _sql_schema_migrations WHERE step = ?", last).one();
      state.storage.sql.exec("DELETE FROM _sql_schema_migrations WHERE step = ?", last);
      return kept;
    });
    expect(await (await send(`${BASE}?run=${runId}`)).text()).toContain(`Storage step ${last - 1} of ${last}, the last applied at`);
    await runInDurableObject(stub, (_run, state) => state.storage.sql.exec("INSERT INTO _sql_schema_migrations (step, name, applied_at) VALUES (?, ?, ?)", last, row.name, row.applied_at));
  });

  it("shows the run's model calls from the usage ledger, each with the step it fell in", async () => {
    const { runId, stub } = await startedRun(asks);
    await parked(stub);
    const [step] = await stub.steps();
    await env.DB.prepare(
      "INSERT INTO model_calls (user_id, at, task, run_id, provider, model, region, plugin_version, status, fallback, input_tokens, output_tokens, duration_ms, cost_usd) VALUES (?, ?, 'match', ?, 'openrouter', 'made-up/model', 'global', 'v1', 200, 0, 120, 8, 900, 0.000042)",
    )
      .bind(userId, step!.startedAt, runId)
      .run();
    const html = await (await send(`${BASE}?run=${runId}`)).text();
    expect(html).toContain('<td data-l="In step">1</td><td data-l="Task" class="mono nowrap">match</td><td data-l="Model" class="mono">made-up/model</td>');
    expect(html).toContain("$0.000042");
  });

  it("serves only the signed-in user's own runs, and refuses a post from another site or with no sign-in", async () => {
    const other = await addUser();
    const theirs = await runWith(asks, {}, { userId: other });
    await theirs.begin();
    await parked(theirs.stub);
    expect((await send(`${BASE}?run=${theirs.runId}`)).status).toBe(404);
    expect((await post({ action: "answer", run: theirs.runId, call: "adk-q", answer: "x" })).status).toBe(400);
    expect((await theirs.stub.waits())[0]!.state).toBe("open");
    expect((await send(`${BASE}?run=not-a-run`)).status).toBe(404);
    expect((await post({ action: "start", kind: "ask" }, { origin: "https://elsewhere.example" })).status).toBe(403);
    expect((await post({ action: "delete" })).status).toBe(400);
    expect((await send(BASE, {}, false)).status).toBe(403);
    expect((await send(BASE, { method: "PUT" })).status).toBe(405);
  });
});

describe("a step's container figures", () => {
  const step = (s: Partial<RunStepRecord>): RunStepRecord => ({
    kind: "start",
    callId: null,
    imageTag: TAG,
    prompts: null,
    startedAt: "2026-11-29T10:00:00.000Z",
    endedAt: "2026-11-29T10:00:05.000Z",
    outcome: "finished",
    detail: null,
    size: "basic",
    readyMs: 1234,
    refusal: null,
    ...s,
  });

  it("gives the start time in seconds, or says the container is starting or never answered", () => {
    expect(containerStart(step({}))).toBe("1.2 s");
    expect(containerStart(step({ readyMs: 0 }))).toBe("0.0 s");
    expect(containerStart(step({ readyMs: null, endedAt: null, outcome: null }))).toBe("starting");
    expect(containerStart(step({ readyMs: null, outcome: "failed" }))).toBe("never answered");
  });

  it("says an image that answered and was then refused answered, with the time and the reason", () => {
    expect(containerStart(step({ readyMs: 3000, outcome: "failed", refusal: "SeamMismatch: started tag <a>" }))).toBe("answered in 3.0 s, then refused: SeamMismatch: started tag &lt;a&gt;");
  });

  it("gives the memory of the instance type the step asked for, from Cloudflare's published table", () => {
    expect(containerMemory(step({}))).toBe('1 GiB <span class="muted">(basic)</span>');
    expect(containerMemory(step({ size: "standard-1" }))).toBe('4 GiB <span class="muted">(standard-1)</span>');
    expect(containerMemory(step({ size: "lite" }))).toBe('256 MiB <span class="muted">(lite)</span>');
    expect(containerMemory(step({ size: "huge-9" }))).toBe("huge-9: not in Cloudflare's table");
  });

  it("shows neither for a step with no container, or one from before the run kept them", () => {
    const none = step({ size: null, readyMs: null });
    expect([containerStart(none), containerMemory(none)]).toEqual(["–", "–"]);
  });
});
