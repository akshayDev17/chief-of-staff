// Admin · Runs: M3's reply control (T22; T15 puts it behind the owner's
// sign-in). The signed-in user starts proof runs, answers what they ask, and
// reads each run's record: its waits, its steps with the image tag each ran
// on and its container's start time and memory, its model calls from the
// usage ledger, and its moves. It serves M3's steps 1, 4 to 7 and 9:
//
// - "Asks you": the proof run makes a real model call and asks its user
//   (`ask_owner`); it parks, and its container stops. Answer it here: a new
//   container on the run's own tag delivers the answer, and the run
//   finishes. The same answer again changes nothing.
// - "Asks you, holding the container": as above, but it first holds its
//   container open for the hold time (L17, 10 minutes), as a browser run will:
//   an answer in that time reaches the live container.
// - "Give up after": a timeout shorter than the wait's own, so a run left
//   unanswered takes its timeout path by itself.
// - "Waits for an email": the run waits (`await_email`) for a mail with a
//   code from the senders named, sent to the user's app address below. This
//   run and the address card are there for a mail source to use: no app
//   address or Email Routing is set up in M3, and the live email check is
//   M6 step 10, by the route T117 chooses (src/mail/routed.ts is one source,
//   built and not set up).
//
// - "Browser check" (T27): the agent's own Chrome opens a page its container
//   serves, and holds it for the user for the hold time. Open the remote
//   view from the run's page to use it (remote-view.ts), then press Done. It
//   makes no model call and reaches nothing outside its container.
//
// Every run here is the signed-in user's own, through their own Chief; ids
// in a form are checked against that user's runs. A proof run costs one or
// two model calls on the user's own OpenRouter key, through M2's pipeline,
// and one basic container for each step (seconds; the holding run up to the
// hold time). The browser check costs no model call and one standard-1
// container, for up to two hold times.
//
// The LinkedIn card (T26, linkedin.ts): the user's LinkedIn switch, every
// open stop with its direct action ("I solved it in the remote view" after a
// security check, captcha or code request; the switch after any other
// challenge), any pause, the sitting in flight, each sitting's signals and
// the learning record's "what the account taught us". A sitting's own page
// shows its signal row and what LinkedIn showed it, with each screenshot,
// served from the user's own sealed files. The switch and "solved" act in
// place, with no page reload; without script they post and come back.

import { adminHead } from "../admin-tabs";
import { readFileStore } from "../agent/cos";
import { NoImageReleased, startAgentRun } from "../agent/start-run";
import { getUserFile } from "../files";
import { readMailExpect } from "../mail/match";
import { instanceType } from "../meter/prices";
import { readBlockedNotice } from "../models/tasks";
import { REMOTE_VIEW_PATH, REPLY_CONTROL_PATH, TASK_MODELS_PATH } from "../paths";
import { CONTROLS_CSS, esc, PAGE_CSS } from "../prices/page";
import { TITLE_ROW_STYLE } from "../providers/page-style";
import type { ProvidersEnv } from "../providers/index";
import type { Chief, KeptBrowserSettings, LinkedInRecord, RunListing } from "./chief";
import { alertTitle, countName, EVENT_NAMES, localTime, summarizeLearning, type LinkedInEvent, type LinkedInState, type PageCounts, type Sitting } from "./linkedin";
import { isOver, MIN_WAIT_TIMEOUT_SECONDS, RUN_STEPS, runObjectName, type Run, type RunMove, type RunRecord, type RunStepRecord, type ViewNow } from "./run";
import type { AppliedStep } from "./storage";
import { HOLD_SECONDS, LONGEST_WAIT_SECONDS, WAIT_POLICIES, type WaitRecord } from "./waits";

export interface ReplyControlEnv extends Pick<ProvidersEnv, "VAULT_KEY"> {
  DB: D1Database;
  CHIEF: DurableObjectNamespace<Chief>;
  RUN: DurableObjectNamespace<Run>;
  // The users' files, where a sitting's screenshots are sealed: not bound
  // until the account has a bucket.
  FILES?: R2Bucket;
}

// The proof runs' types, as the agent image names them (agent/cos_agent/runs.py).
export const PROOF_TYPES = { ask: "proof", hot: "proof_hot", email: "proof_email", browser: "browser_check" } as const;
export const BROWSER_START_TEXT = "Check the browser.";
// What the run's page and the remote view say until a step's browser can be shown.
export const VIEW_STARTING = "Browser starting…";

export const DEFAULT_QUESTION = "Notice period?";
export const DEFAULT_FACTS = ["Used SQL daily for 4 years", "Speaks French"];
export const EMAIL_START_TEXT = "Wait for the email with your verification code, then reply with the code.";

const RUN_ID = /^[0-9a-f-]{36}$/;
const CALL_ID = /^[A-Za-z0-9._:-]{1,120}$/;
const ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const MAX_QUESTION = 300;
const MAX_FACT = 200;
const MAX_FACTS = 10;
const MAX_ANSWER = 2000;
const LISTED_RUNS = 20;

export interface ModelCallRow {
  at: string;
  task: string;
  model: string;
  status: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface RunView {
  record: RunRecord;
  waits: WaitRecord[];
  steps: RunStepRecord[];
  moves: RunMove[];
  calls: ModelCallRow[];
  // The storage steps the run's object has applied (its
  // _sql_schema_migrations rows), against RUN_STEPS: a release that adds a
  // step shows here as the version moving up one.
  storageSteps: AppliedStep[];
  // The user's browser locale and time zone (chief.ts), or null before
  // their first remote view.
  browserSettings: KeptBrowserSettings | null;
  // Whether the run's Chrome can be shown in the remote view now.
  viewNow: ViewNow;
}

export class Refused extends Error {}

const proofText = (question: string, facts: string[]): string => `A form asks: "${question}" Facts: ${facts.map((f) => `"${f}"`).join("; ")}.`;

const readAddresses = async (db: D1Database, userId: string): Promise<string[]> =>
  (await db.prepare("SELECT address FROM app_mail_addresses WHERE user_id = ? ORDER BY added_at, address").bind(userId).all<{ address: string }>()).results.map((r) => r.address);

export const runStubFor = (env: ReplyControlEnv, userId: string, runId: string) => env.RUN.getByName(runObjectName(userId, runId));

export async function ownRun(env: ReplyControlEnv, userId: string, runId: string): Promise<void> {
  if (!RUN_ID.test(runId) || !(await env.CHIEF.getByName(userId).runs(userId)).some((r) => r.runId === runId)) throw new Refused("That is not one of your runs.");
}

export async function readRunView(env: ReplyControlEnv, userId: string, runId: string): Promise<RunView> {
  const stub = runStubFor(env, userId, runId);
  const record = await stub.record();
  if (!record) throw new Refused("That run holds nothing yet.");
  const [waits, steps, moves, storageSteps, calls, browserSettings, viewNow] = await Promise.all([
    stub.waits(),
    stub.steps(),
    stub.moves(),
    stub.storageSteps(),
    env.DB.prepare("SELECT at, task, model, status, input_tokens, cached_input_tokens, output_tokens, cost_usd FROM model_calls WHERE user_id = ? AND run_id = ? ORDER BY at, id")
      .bind(userId, runId)
      .all<ModelCallRow>()
      .then((r) => r.results),
    record.browser ? env.CHIEF.getByName(userId).browserSettings(userId) : Promise.resolve(null),
    stub.viewNow(),
  ]);
  return { record, waits, steps, moves, calls, storageSteps, browserSettings, viewNow };
}

// "Storage step 4 of 4, the last applied at …": the object's own storage
// version, read only.
export function storageVersion(applied: AppliedStep[]): string {
  const last = applied.at(-1);
  if (!last) return `Storage step 0 of ${RUN_STEPS.length}.`;
  return `Storage step ${last.step} of ${RUN_STEPS.length}, the last applied at ${when(last.appliedAt)}.`;
}

type FormValue = ReturnType<FormData["get"]>;

const minutesField = (value: FormValue): number | undefined => {
  if (value === null || value === "") return undefined;
  const minutes = Number(value);
  const max = LONGEST_WAIT_SECONDS / 60;
  if (!Number.isInteger(minutes) || minutes < MIN_WAIT_TIMEOUT_SECONDS / 60 || minutes > max) throw new Refused(`Give up after a whole number of minutes, from ${MIN_WAIT_TIMEOUT_SECONDS / 60} to ${max}.`);
  return minutes * 60;
};

const textField = (value: FormValue): string => (typeof value === "string" ? value.trim() : "");

async function startProof(env: ReplyControlEnv, userId: string, form: FormData): Promise<string> {
  const kind = textField(form.get("kind"));
  const waitTimeoutSeconds = minutesField(form.get("timeout"));
  const timeout = waitTimeoutSeconds !== undefined ? { waitTimeoutSeconds } : {};
  try {
    if (kind === "ask" || kind === "hot") {
      const question = textField(form.get("question"));
      const facts = textField(form.get("facts"))
        .split("\n")
        .map((f) => f.trim())
        .filter(Boolean);
      if (!question || question.length > MAX_QUESTION) throw new Refused(`The question is 1 to ${MAX_QUESTION} characters.`);
      if (facts.length > MAX_FACTS || facts.some((f) => f.length > MAX_FACT)) throw new Refused(`At most ${MAX_FACTS} facts, each at most ${MAX_FACT} characters.`);
      return (await startAgentRun(env, { userId, type: PROOF_TYPES[kind], text: proofText(question, facts), ...timeout })).runId;
    }
    if (kind === "email") {
      if (!(await readAddresses(env.DB, userId)).length) throw new Refused("Add your app mail address first: the run waits for mail sent to it.");
      let mail;
      try {
        mail = readMailExpect({ from: textField(form.get("from")).split(/[\s,]+/).filter(Boolean), subject: textField(form.get("subject")) || undefined });
      } catch (error) {
        throw new Refused(`The senders: ${error instanceof Error ? error.message : String(error)}.`);
      }
      return (await startAgentRun(env, { userId, type: PROOF_TYPES.email, text: EMAIL_START_TEXT, mail, ...timeout })).runId;
    }
    if (kind === "browser") {
      return (await startAgentRun(env, { userId, type: PROOF_TYPES.browser, text: BROWSER_START_TEXT, browser: true })).runId;
    }
  } catch (error) {
    if (error instanceof NoImageReleased) throw new Refused("No agent image is released yet, so no run can start.");
    throw error;
  }
  throw new Refused("Choose a kind of proof run.");
}

async function answerRun(env: ReplyControlEnv, userId: string, form: FormData): Promise<{ runId: string; said: string }> {
  const runId = textField(form.get("run"));
  const callId = textField(form.get("call"));
  const answer = textField(form.get("answer"));
  await ownRun(env, userId, runId);
  if (!CALL_ID.test(callId)) throw new Refused("That is not one of this run's questions.");
  if (!answer || answer.length > MAX_ANSWER) throw new Refused(`An answer is 1 to ${MAX_ANSWER} characters.`);
  const stub = runStubFor(env, userId, runId);
  const wait = (await stub.waits()).find((w) => w.callId === callId);
  if (!wait || wait.name !== "ask_owner") throw new Refused("That is not one of this run's questions.");
  const answered = await stub.answer(callId, { status: "answered", answer }, "reply");
  return { runId, said: answered.changed ? "answered" : answered.wait.state === "ended" ? "ended" : "already" };
}

async function deliverRunAgain(env: ReplyControlEnv, userId: string, form: FormData): Promise<string> {
  const runId = textField(form.get("run"));
  const callId = textField(form.get("call"));
  await ownRun(env, userId, runId);
  if (!CALL_ID.test(callId)) throw new Refused("That is not one of this run's waits.");
  try {
    await runStubFor(env, userId, runId).deliverAgain(callId);
  } catch {
    throw new Refused("That wait has no result waiting to be delivered.");
  }
  return runId;
}

// A new single-use link to the run's Chrome (view.ts): the remote view's page
// opens with it. With no browser open, back to the run's page, which says so;
// with one still starting, back to the run's page, whose remote view card
// says that.
async function viewLink(env: ReplyControlEnv, userId: string, form: FormData): Promise<string> {
  const runId = textField(form.get("run"));
  await ownRun(env, userId, runId);
  try {
    const token = await runStubFor(env, userId, runId).mintViewLink(userId);
    return `${REMOTE_VIEW_PATH}?run=${encodeURIComponent(runId)}&t=${encodeURIComponent(token)}`;
  } catch (error) {
    const starting = (error instanceof Error ? error.message : String(error)).includes("browser is starting");
    return `${REPLY_CONTROL_PATH}?run=${encodeURIComponent(runId)}${starting ? "" : "&said=no-browser"}`;
  }
}

async function addAddress(db: D1Database, userId: string, form: FormData, now: Date): Promise<void> {
  const address = textField(form.get("address")).toLowerCase();
  if (!ADDRESS.test(address)) throw new Refused("That is not an email address.");
  const taken = await db
    .prepare("INSERT INTO app_mail_addresses (address, user_id, added_at) VALUES (?, ?, ?) ON CONFLICT (address) DO NOTHING RETURNING address")
    .bind(address, userId, now.toISOString())
    .first();
  if (!taken) {
    const holder = await db.prepare("SELECT user_id FROM app_mail_addresses WHERE address = ?").bind(address).first<{ user_id: string }>();
    if (holder?.user_id !== userId) throw new Refused("That address delivers to another user.");
  }
}

const removeAddress = async (db: D1Database, userId: string, form: FormData): Promise<void> => {
  await db.prepare("DELETE FROM app_mail_addresses WHERE address = ? AND user_id = ?").bind(textField(form.get("address")).toLowerCase(), userId).run();
};

// ----- rendering -----

const when = (iso: string | null): string => (iso ? esc(iso.replace("T", " ").replace(/\.\d+Z$/, "Z").replace(/Z$/, " UTC")) : "–");

const duration = (seconds: number): string => {
  if (seconds % 86400 === 0) return `${seconds / 86400} day${seconds === 86400 ? "" : "s"}`;
  if (seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? "" : "s"}`;
  return `${Math.round(seconds / 60)} minute${seconds === 60 ? "" : "s"}`;
};

const TYPE_NAMES: Record<string, string> = { proof: "Asks you", proof_hot: "Asks you, holding the container", proof_email: "Waits for an email", browser_check: "Browser check" };
const typeName = (type: string): string => esc(TYPE_NAMES[type] ?? type);

const NEXT_STEPS: Record<string, string> = {
  stop: "the run stops, unanswered",
  ask_owner: "the run asks you for the code instead",
  withdraw: "the invitation is withdrawn",
  follow_up: "one follow-up is sent",
  close_thread: "the thread is closed",
};
const nextStep = (step: string): string => esc(NEXT_STEPS[step] ?? step);

// A step's container: how long it took to start (as the Worker timed it,
// run.ts inContainer), and its memory, from the instance type it was started
// as at Cloudflare's published size (prices/cloudflare-containers.json).
// Cloudflare's container API reports neither figure to the Worker. "–": no
// container started, or the step is from before the run kept them. "Never
// answered" is the readiness timeout; an image that answered and was then
// refused shows its time and the reason.
export function containerStart(s: RunStepRecord): string {
  const seconds = s.readyMs === null ? null : `${(s.readyMs / 1000).toFixed(1)} s`;
  if (seconds !== null && s.refusal !== null) return `answered in ${seconds}, then refused: ${esc(s.refusal)}`;
  if (seconds !== null) return seconds;
  if (s.size === null) return "–";
  return s.endedAt === null ? "starting" : "never answered";
}

// The versions a step met, as its image reported them on /v1/info: "–"
// before the image answered, and for a step from before the run kept them.
export function stepVersions(s: RunStepRecord): string {
  if (s.seam === null) return "–";
  return `seam ${s.seam} · ADK ${esc(s.adk ?? "–")} · Chrome ${esc(s.chrome ?? "–")}`;
}

export function containerMemory(s: RunStepRecord): string {
  if (s.size === null) return "–";
  const type = instanceType(s.size);
  if (!type) return `${esc(s.size)}: not in Cloudflare's table`;
  const memory = type.memoryGiB >= 1 ? `${type.memoryGiB} GiB` : `${type.memoryGiB * 1024} MiB`;
  return `${memory} <span class="muted">(${esc(s.size)})</span>`;
}

function waitSummary(w: WaitRecord): string {
  if (w.name === "ask_owner") return `asks: “${esc(String(w.args.question ?? ""))}”`;
  if (w.name === "await_email" && w.mail) {
    const subject = w.mail.expects.subject ? `, subject holding “${esc(w.mail.expects.subject)}”` : "";
    return `waits for an email with a ${esc(w.mail.kind)} from ${esc(w.mail.expects.from.join(", "))}${subject}`;
  }
  return esc(w.name);
}

function waitState(w: WaitRecord, runFinished: boolean): string {
  if (w.state === "open") return w.holdUntil && Date.parse(w.holdUntil) > Date.now() ? "open, the container held for an answer" : "open";
  if (w.state === "ended") return "ended: the run finished before it was answered";
  const closed = w.closedBy === "timeout" ? "timed out" : w.closedBy === "mail" ? "answered by mail" : "answered";
  if (w.deliveredAt) return `${closed}; delivered ${w.deliveredBy === "live" ? "to the live container" : "in a new container"}`;
  if (runFinished) return `${closed}; never delivered: the run finished first`;
  if (w.nextDeliveryAt) return `${closed}; delivery due ${when(w.nextDeliveryAt)}${w.failedDeliveries ? ` (${w.failedDeliveries} failed)` : ""}`;
  return `${closed}; delivery failed ${w.failedDeliveries} times`;
}

const page = (title: string, body: string, refresh = false) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? '<meta http-equiv="refresh" content="5">' : ""}
<title>${esc(title)} · Admin · Chief of staff</title>
<style>${PAGE_CSS}${CONTROLS_CSS}${TITLE_ROW_STYLE}
.starts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr)); gap: 16px; align-items: start; }
form.stack { display: grid; gap: 8px; max-width: 640px; margin: 8px 0 4px; }
.starts form.stack { max-width: none; margin: 0; }
form.stack label { display: grid; gap: 3px; font-size: .9rem; }
form.stack .check { display: flex; gap: 8px; align-items: center; }
textarea.f { font: inherit; padding: 6px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--text); width: 100%; min-height: 4.2em; }
textarea.f:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
fieldset { border: 1px solid var(--line); border-radius: 10px; padding: 8px 12px 12px; margin: 0; }
legend { font-size: .9rem; color: var(--muted); padding: 0 4px; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: .8rem/1.4 ui-monospace, Menlo, monospace; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 10px; }
td.mono, span.mono { font: .82rem/1.4 ui-monospace, Menlo, monospace; overflow-wrap: anywhere; }
td.nowrap, span.nowrap { white-space: nowrap; overflow-wrap: normal; }
table.stackable td.mono::before { font: 600 .75rem/1.45 Georgia, "Iowan Old Style", serif; }
.result { margin: 0; padding: 0; list-style: none; }
.inline { display: inline; margin: 0; }
#linkedin .row, #sitting .row { margin: 8px 0; }
</style>
</head>
<body>
<main class="screen">
${adminHead(title === "Runs" ? REPLY_CONTROL_PATH : "")}
${body}
</main>
${IN_PAGE_SCRIPT}
</body>
</html>`;

const html = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const banner = (text: string, kind: "ok" | "warn", role = "status") => `<div class="banner ${kind}" role="${role}">${text}</div>`;

// A step that failed because every model its task has saved is blocked by the
// user's settings at the provider (models/tasks.ts readBlockedNotice): the
// notice, with Choose another on the task's row. Undefined for any other words.
export function blockedNoticeHtml(detail: string | null | undefined): string | undefined {
  const notice = readBlockedNotice(detail);
  return notice ? `${esc(notice.text)}. <a href="${TASK_MODELS_PATH}#task-${esc(notice.task.id)}">Choose another</a>` : undefined;
}

const SAID: Record<string, string> = {
  started: "Started. Its first step runs in a container now; this page refreshes until it parks or finishes.",
  answered: "Answered. The run takes it in a new container on its own image tag; this page refreshes until it does.",
  already: "That question was already answered, so this answer changed nothing.",
  ended: "The run finished before this was answered, so the answer changed nothing.",
  again: "Delivering again now.",
  "no-browser": "This run has no browser open now, so there is nothing to show.",
};

function renderStartForms(addresses: string[]): string {
  const hold = duration(HOLD_SECONDS);
  const ask = `<form method="post" class="stack">
<input type="hidden" name="action" value="start">
<fieldset><legend>Asks you</legend>
<label>The form's question<input class="f" name="question" maxlength="${MAX_QUESTION}" value="${esc(DEFAULT_QUESTION)}" required></label>
<label>Facts it may answer from, one a line<textarea class="f" name="facts">${esc(DEFAULT_FACTS.join("\n"))}</textarea></label>
<label class="check"><input type="radio" name="kind" value="ask" checked> Park at once, and wait with nothing running</label>
<label class="check"><input type="radio" name="kind" value="hot"> Hold the container open for my answer for ${hold} first, as a browser run will</label>
<label>Give up after this many minutes (blank: the question's own ${duration(WAIT_POLICIES.ask_owner.timeoutSeconds)})<input class="f" name="timeout" type="number" min="1" max="${LONGEST_WAIT_SECONDS / 60}" inputmode="numeric"></label>
<div><button type="submit" class="btn">Start</button></div>
</fieldset>
</form>`;
  const email = addresses.length
    ? `<form method="post" class="stack">
<input type="hidden" name="action" value="start"><input type="hidden" name="kind" value="email">
<fieldset><legend>Waits for an email</legend>
<p class="small muted">The run waits for a mail with a code (4 to 8 digits, in the subject or the body) sent to ${addresses.map((a) => `<span class="mono">${esc(a)}</span>`).join(" or ")}, from a sender named here. A mail from anyone else, or with no code, leaves it waiting.</p>
<label>Senders it may come from: addresses or domains, separated by spaces<input class="f" name="from" required placeholder="you@example.com"></label>
<label>Words the subject must hold (optional)<input class="f" name="subject" placeholder="test code"></label>
<label>Give up after this many minutes (blank: the wait's own ${duration(WAIT_POLICIES.await_email.timeoutSeconds)})<input class="f" name="timeout" type="number" min="1" max="${LONGEST_WAIT_SECONDS / 60}" inputmode="numeric"></label>
<div><button type="submit" class="btn">Start</button></div>
</fieldset>
</form>`
    : `<p class="small muted">A run that waits for an email needs your app mail address first (below).</p>`;
  const browser = `<form method="post" class="stack">
<input type="hidden" name="action" value="start"><input type="hidden" name="kind" value="browser">
<fieldset><legend>Browser check</legend>
<p class="small">The agent's own Chrome opens a test page and holds it for you for ${hold}. Open the remote view from the run to use it, then press Done.</p>
<details class="more"><summary>What it uses</summary><p class="small muted">No model call. A standard-1 container (1/2 vCPU, 4 GiB) for up to ${duration(2 * HOLD_SECONDS)}, at most about $0.074 an hour beyond Cloudflare's included amounts. The page is served by the container itself; nothing leaves it.</p></details>
<div><button type="submit" class="btn">Start</button></div>
</fieldset>
</form>`;
  return `<section class="card"><h2>Start a proof run</h2><div class="starts">${ask}${email}${browser}</div></section>`;
}

// A browser run with a step in its container: the way into its Chrome. Until
// the image has accepted the step the action is shown disabled; the page's
// refresh while a step is under way turns it live.
function renderViewCard(record: RunRecord, waits: WaitRecord[], kept: KeptBrowserSettings | null, now: ViewNow): string {
  if (now === "none") return "";
  const open = now === "open";
  const held = waits.find((w) => w.state === "open" && w.name === "ask_owner" && w.holdUntil !== null && Date.parse(w.holdUntil) > Date.now());
  // A first sitting's Chrome starts once the view gives it the user's locale and time zone.
  const what = !open ? VIEW_STARTING : held ? `It waits for you: “${esc(String(held.args.question ?? ""))}”` : kept ? "Its browser is open." : "Its browser starts when you open the remote view.";
  return `<section class="card"><h2>Remote view</h2><p>${what}</p>
<form method="post"><input type="hidden" name="action" value="view-link"><input type="hidden" name="run" value="${esc(record.runId)}"><button type="submit" class="btn"${open ? "" : " disabled"}>Open the remote view</button></form>
<p class="small muted">Each link works once and ends within minutes.</p></section>`;
}

// Where a browser run's locale and time zone come from.
function browserLine(record: RunRecord, kept: KeptBrowserSettings | null): string {
  if (!record.browser) return "";
  const where = kept
    ? `locale <span class="mono">${esc(kept.locale)}</span> and time zone <span class="mono">${esc(kept.timeZone)}</span>, taken from your browser at ${when(kept.takenAt)}`
    : "your locale and time zone, taken from your browser when you first open the remote view";
  return `<p class="small">It drives Chrome at standard-1, with ${where}.</p>`;
}

function renderAddresses(addresses: string[]): string {
  const list = addresses.length
    ? `<ul>${addresses
        .map(
          (a) =>
            `<li><span class="mono">${esc(a)}</span> <form method="post" class="inline"><input type="hidden" name="action" value="remove-address"><input type="hidden" name="address" value="${esc(a)}"><button type="submit" class="btn secondary">Remove</button></form></li>`,
        )
        .join("")}</ul>`
    : `<p class="small muted">None yet.</p>`;
  return `<section class="card"><h2>Your app mail address</h2>
<p class="small">An address the app owns, for a mail source that hands this app its mail; mail sent to it reaches your waiting runs once a source is set up. It never goes on an application.</p>
${list}
<form method="post" class="stack"><input type="hidden" name="action" value="add-address">
<label>Address<input class="f" name="address" type="email" required></label>
<div><button type="submit" class="btn secondary">Add</button></div></form></section>`;
}

// ----- LinkedIn (T26) -----

const LINKEDIN_CARD_ID = "linkedin";
const SITTING_CARD_ID = "sitting";
const LISTED_SITTINGS = 10;

const gap = (seconds: number | null): string => {
  if (seconds === null) return "first";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 2 * 86400) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} days`;
};

const pageList = (pages: PageCounts): string => {
  const entries = Object.entries(pages).filter(([, n]) => n);
  if (!entries.length) return "none";
  const total = entries.reduce((a, [, n]) => a + (n ?? 0), 0);
  return `${total}: ${entries.map(([kind, n]) => `${esc(kind.replaceAll("_", " "))} ${n}`).join(", ")}`;
};

const sessionText = (s: Sitting): string => {
  if (s.session.signedIn === null) return "–";
  const age = s.session.ageSeconds === null ? "" : `, ${gap(s.session.ageSeconds).replace("first", "new")} old`;
  return `${s.session.signedIn ? "signed in" : "signed out"}${age}`;
};

const exitText = (s: Sitting): string =>
  s.exit.result === null ? "–" : `${esc(s.exit.result)}${s.exit.address ? ` · <span class="mono">${esc(s.exit.address)}</span>` : ""}${s.exit.place ? ` · ${esc(s.exit.place)}` : ""}`;

const browserText = (s: Sitting): string =>
  s.browser.version === null ? "–" : `Chrome ${esc(s.browser.version)} · ${esc(s.browser.windowSize ?? "")} · ${esc(s.browser.locale ?? "")} · ${esc(s.browser.timeZone ?? "")}`;

const runLink = (runId: string, label: string): string => `<a href="${REPLY_CONTROL_PATH}?run=${encodeURIComponent(runId)}">${label}</a>`;

// An in-page action: posts, and the page swaps in the card it gets back;
// without script, the post comes back to the same page.
const inPageForm = (fields: Record<string, string>, view: string, button: string, secondary = false): string =>
  `<form method="post" class="inline" data-in-page><input type="hidden" name="view" value="${esc(view)}">${Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("")}<button type="submit" class="btn${secondary ? " secondary" : ""}">${button}</button></form>`;

// One open stop, as its alert: what LinkedIn showed, where, and its action.
function stopAlert(stop: LinkedInEvent, view: string): string {
  const job = stop.jobUrl ? ` Job page: <a href="${esc(stop.jobUrl)}" rel="noreferrer">${esc(stop.jobUrl)}</a>.` : "";
  const action = stop.stop === "solve" ? inPageForm({ action: "linkedin-solved", event: String(stop.id) }, view, "I solved it in the remote view") : "";
  return banner(
    `<strong>${esc(alertTitle(stop.kind))}</strong><br>LinkedIn showed: “${esc(stop.words)}”.${job} <span class="small muted">${when(stop.at)}${stop.runId === view ? "" : `, ${runLink(stop.runId, "in its sitting")}`}.</span>${action ? `<div class="row">${action}</div>` : ""}`,
    "warn",
    "alert",
  );
}

function switchRow(state: LinkedInState, view: string): string {
  const off = state.switchBy === "stop rule" ? "Off: the stop rule turned it off." : "Off.";
  const line = state.switchOn ? "On." : off;
  const button = state.switchOn
    ? inPageForm({ action: "linkedin-switch", on: "0" }, view, "Turn LinkedIn off", true)
    : inPageForm({ action: "linkedin-switch", on: "1" }, view, state.switchBy === "stop rule" ? "Turn LinkedIn back on" : "Turn LinkedIn on");
  return `<div class="row"><span><strong>LinkedIn switch:</strong> ${line}</span>${button}</div>`;
}

// What the LinkedIn work can do now: stopped, paused, off, a sitting under way, or free.
function linkedinStatus(state: LinkedInState, view: string, now: Date): string {
  const stops = state.stops.map((s) => stopAlert(s, view)).join("");
  const paused = state.pausedUntil && Date.parse(state.pausedUntil) > now.getTime() ? banner(`LinkedIn work is paused until ${when(state.pausedUntil)}${state.pausedWhy ? `, ${esc(state.pausedWhy)}` : ""}.`, "warn") : "";
  const sitting = state.sittingRun ? `<p>A sitting is running: ${runLink(state.sittingRun, "open it")}.</p>` : "";
  return `${stops}${paused}${switchRow(state, view)}${sitting}`;
}

function sittingsTable(sittings: Sitting[], events: LinkedInEvent[]): string {
  if (!sittings.length) return `<p class="small muted">No sittings yet.</p>`;
  const rows = sittings
    .slice(0, LISTED_SITTINGS)
    .map((s) => {
      const shown = events.filter((e) => e.runId === s.runId).length;
      return `<tr><td data-l="Started">${when(s.startedAt)} <span class="small muted">(${esc(localTime(s.startedAt, s.browser.timeZone))})</span></td><td data-l="Ended">${s.endedAt ? `${when(s.endedAt)} <span class="small muted">${esc(s.endedHow ?? "")}</span>` : "running"}</td><td data-l="Gap">${gap(s.gapSeconds)}</td><td data-l="Pages">${pageList(s.pages)}</td><td data-l="Session">${sessionText(s)}</td><td data-l="Exit">${exitText(s)}</td><td data-l="Browser">${browserText(s)}</td><td data-l="LinkedIn showed">${shown || "nothing"}</td><td data-l="">${runLink(s.runId, "Open")}</td></tr>`;
    })
    .join("");
  const newest = sittings.length > LISTED_SITTINGS ? `<p class="small muted">The ${LISTED_SITTINGS} newest of ${sittings.length}.</p>` : "";
  return `${newest}<div class="tbl-wrap"><table class="stackable"><thead><tr><th>Started</th><th>Ended</th><th>Gap</th><th>Pages</th><th>Session</th><th>Exit</th><th>Browser</th><th>LinkedIn showed</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export interface CrossAccountCount {
  what: string;
  count: number;
}

const readCrossAccountCounts = async (db: D1Database): Promise<CrossAccountCount[]> =>
  (await db.prepare("SELECT what, SUM(count) AS count FROM linkedin_counts GROUP BY what ORDER BY what").all<CrossAccountCount>()).results;

function learningDetails(record: LinkedInRecord, across: CrossAccountCount[]): string {
  const summary = summarizeLearning(record.sittings, record.events, null);
  const list = (items: string[]) => (items.length ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : `<p class="small muted">Nothing.</p>`);
  const acrossLine = across.length ? `<p class="small">${across.map((c) => `${esc(countName(c.what))}: ${c.count}`).join(" · ")}</p>` : `<p class="small muted">Nothing yet.</p>`;
  return `<details class="more"><summary>What the account taught us</summary>
<h3 class="small">What changed</h3>${list(summary.changed)}
<h3 class="small">What was seen</h3>${list(summary.seen)}
<h3 class="small">Caps you may want lowered</h3>${list(summary.caps)}
<h3 class="small">Across accounts, counts only</h3>${acrossLine}
</details>`;
}

export function renderLinkedInCard(state: LinkedInState, record: LinkedInRecord, across: CrossAccountCount[], now: Date): string {
  return `<section class="card" id="${LINKEDIN_CARD_ID}"><h2>LinkedIn</h2>${linkedinStatus(state, "home", now)}
<h3 class="small">Sittings</h3>${sittingsTable(record.sittings, record.events)}${learningDetails(record, across)}</section>`;
}

function eventRows(events: LinkedInEvent[], runId: string): string {
  return events
    .map((e) => {
      const shot = e.screenshot ? `<a href="${REPLY_CONTROL_PATH}?run=${encodeURIComponent(runId)}&amp;screenshot=${e.id}">Screenshot</a>` : `<span class="small muted">${esc(e.screenshotNote ?? "–")}</span>`;
      const stop = e.stop === null ? "–" : e.closedAt ? `ended ${when(e.closedAt)}: ${esc(e.closedHow ?? "")}` : "open: all LinkedIn work is stopped";
      return `<tr><td data-l="At">${when(e.at)}</td><td data-l="What">${esc(EVENT_NAMES[e.kind])}</td><td data-l="During">${e.during === "sign_in" ? "your own sign-in" : "the agent's work"}</td><td data-l="Its words">“${esc(e.words)}”</td><td data-l="Page" class="mono">${esc(e.pageUrl ?? "–")}</td><td data-l="Job page" class="mono">${esc(e.jobUrl ?? "–")}</td><td data-l="Action">${esc(e.action ?? "–")}</td><td data-l="Screenshot">${shot}</td><td data-l="Stop">${stop}</td></tr>`;
    })
    .join("");
}

// A sitting's own section on its run's page: the stops it raised, its
// signal row, and everything LinkedIn showed it.
export function renderSittingCard(state: LinkedInState, sitting: Sitting, events: LinkedInEvent[], now: Date): string {
  const view = sitting.runId;
  const own = state.stops.filter((s) => s.runId === sitting.runId);
  const others = state.stops.length - own.length;
  const status = `${own.map((s) => stopAlert(s, view)).join("")}${others ? banner(`All LinkedIn work is stopped by another sitting's alert. ${runLink(state.stops.find((s) => s.runId !== sitting.runId)!.runId, "Open it")}.`, "warn", "alert") : ""}${state.pausedUntil && Date.parse(state.pausedUntil) > now.getTime() ? banner(`LinkedIn work is paused until ${when(state.pausedUntil)}${state.pausedWhy ? `, ${esc(state.pausedWhy)}` : ""}.`, "warn") : ""}`;
  const facts = [
    ["Pages", pageList(sitting.pages)],
    ["Session at the start", sessionText(sitting)],
    ["Exit check", exitText(sitting)],
    ["Browser", browserText(sitting)],
    ["Local time at the start", esc(localTime(sitting.startedAt, sitting.browser.timeZone))],
    ["Gap since the previous sitting", gap(sitting.gapSeconds)],
    ["Ended", sitting.endedAt ? `${when(sitting.endedAt)} (${esc(sitting.endedHow ?? "")})` : "not yet"],
    ["Stopped because", sitting.refused ? esc(sitting.refused) : "–"],
    ["Outreach sent, Easy Apply submitted", "– (from M12 and M15)"],
  ]
    .map(([k, v]) => `<tr><th scope="row">${k}</th><td>${v}</td></tr>`)
    .join("");
  const rows = eventRows(events, sitting.runId);
  return `<section class="card" id="${SITTING_CARD_ID}"><h2>LinkedIn sitting</h2>${status}${state.sittingRun === sitting.runId ? switchRow(state, view) : ""}
<div class="tbl-wrap"><table>${facts}</table></div>
<h3 class="small">What LinkedIn showed</h3>${rows ? `<div class="tbl-wrap"><table class="stackable"><thead><tr><th>At</th><th>What</th><th>During</th><th>Its words</th><th>Page</th><th>Job page</th><th>Action</th><th>Screenshot</th><th>Stop</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="small muted">Nothing.</p>`}</section>`;
}

// The in-page script: an action form posts with `x-in-page`, and the card
// the reply holds replaces the one the form sits in. A failed fetch posts the
// form the ordinary way.
const IN_PAGE_SCRIPT = `<script>
document.addEventListener("submit", async (event) => {
  const form = event.target.closest("form[data-in-page]");
  if (!form) return;
  event.preventDefault();
  const card = form.closest("section.card");
  for (const b of form.querySelectorAll("button")) b.disabled = true;
  try {
    const reply = await fetch(location.href, { method: "POST", body: new URLSearchParams(new FormData(form)), headers: { "x-in-page": "1" } });
    if (!(reply.headers.get("content-type") || "").startsWith("text/html")) throw new Error("not a card");
    const html = await reply.text();
    if (card) card.outerHTML = html;
  } catch {
    form.submit();
  }
});
</script>`;

async function readScreenshot(env: ReplyControlEnv, userId: string, runId: string, eventId: string): Promise<Response> {
  const id = Number(eventId);
  const event = Number.isInteger(id) && id > 0 ? await env.CHIEF.getByName(userId).linkedinEventById(userId, id) : undefined;
  if (!event || event.runId !== runId || !event.screenshot) throw new Refused("That sitting kept no such screenshot.");
  const store = await readFileStore(env);
  if (typeof store === "string") throw new Refused(`The screenshot cannot be read: ${store}.`);
  const bytes = await getUserFile(store, userId, event.screenshot);
  if (!bytes) throw new Refused("That screenshot is no longer in your files.");
  return new Response(bytes, { headers: { "content-type": event.screenshot.endsWith(".jpg") ? "image/jpeg" : "image/png", "cache-control": "private, no-store" } });
}

// The switch or "solved", from the LinkedIn card or a sitting's page.
async function actOnLinkedIn(env: ReplyControlEnv, userId: string, form: FormData, now: Date): Promise<void> {
  const chief = env.CHIEF.getByName(userId);
  const action = form.get("action");
  if (action === "linkedin-switch") {
    const on = textField(form.get("on"));
    if (on !== "0" && on !== "1") throw new Refused("Turn LinkedIn on or off.");
    await chief.setLinkedInSwitch(userId, on === "1", now);
    return;
  }
  const id = Number(textField(form.get("event")));
  if (!Number.isInteger(id) || id <= 0) throw new Refused("That is not one of your LinkedIn stops.");
  const solved = await chief.markLinkedInSolved(userId, id, now);
  if ("refused" in solved) throw new Refused("That is not a security check, captcha or code request that stopped LinkedIn.");
}

// The card an in-page action swaps in: the LinkedIn card, or a sitting's.
async function renderLinkedInView(env: ReplyControlEnv, userId: string, view: string, now: Date, notice = ""): Promise<string> {
  const chief = env.CHIEF.getByName(userId);
  const [state, record] = await Promise.all([chief.linkedin(userId, now), chief.linkedinRecord(userId)]);
  const sitting = view === "home" ? undefined : record.sittings.find((s) => s.runId === view);
  const card = sitting ? renderSittingCard(state, sitting, record.events.filter((e) => e.runId === sitting.runId), now) : renderLinkedInCard(state, record, await readCrossAccountCounts(env.DB), now);
  return notice ? card.replace("</h2>", `</h2>${notice}`) : card;
}

interface ListedRun {
  listing: RunListing;
  record: RunRecord | null;
  waits: WaitRecord[];
}

// What a run in the list waits on: its open record, or, parked with none
// open, the closed one whose result has not reached it yet.
function waitingOn(record: RunRecord | null, waits: WaitRecord[]): string {
  const open = waits.find((w) => w.state === "open");
  if (open) return waitSummary(open);
  const undelivered = waits.find((w) => w.state !== "open" && !w.deliveredAt);
  if (record?.state === "parked" && undelivered) return `${esc(undelivered.name)}: ${waitState(undelivered, false)}`;
  return "–";
}

function renderRunsList(runs: ListedRun[], total: number): string {
  if (!runs.length) return `<section class="card"><h2>Your runs</h2><p class="small muted">None yet.</p></section>`;
  const rows = runs
    .map(({ listing, record, waits }) => {
      const link = `${REPLY_CONTROL_PATH}?run=${encodeURIComponent(listing.runId)}`;
      return `<tr><td data-l="Started">${when(listing.startedAt)}</td><td data-l="Kind">${typeName(listing.type)}</td><td data-l="State">${esc(record?.state ?? "–")}</td><td data-l="Image tag" class="mono nowrap">${esc(listing.imageTag)}</td><td data-l="Waiting on">${waitingOn(record, waits)}</td><td data-l=""><a href="${esc(link)}">Open</a></td></tr>`;
    })
    .join("");
  const newest = total > runs.length ? `<p class="small muted">The ${runs.length} newest of ${total}.</p>` : "";
  return `<section class="card"><h2>Your runs</h2>${newest}<div class="tbl-wrap"><table class="stackable"><thead><tr><th>Started</th><th>Kind</th><th>State</th><th>Image tag</th><th>Waiting on</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function renderAnswerForm(runId: string, w: WaitRecord): string {
  return `<form method="post" class="stack"><input type="hidden" name="action" value="answer"><input type="hidden" name="run" value="${esc(runId)}"><input type="hidden" name="call" value="${esc(w.callId)}">
<label>Your answer to “${esc(String(w.args.question ?? ""))}”<input class="f" name="answer" maxlength="${MAX_ANSWER}" required></label>
<div><button type="submit" class="btn">Send the answer</button></div></form>`;
}

function renderRun(view: RunView, addresses: string[], sitting = ""): string {
  const { record, waits, steps, moves, calls, storageSteps, browserSettings, viewNow } = view;
  const runId = record.runId;
  const open = waits.filter((w) => w.state === "open");
  const lastStep = steps.at(-1);
  const blocked = lastStep?.outcome === "failed" ? blockedNoticeHtml(lastStep.detail) : undefined;
  const status =
    blocked
      ? banner(blocked, "warn", "alert")
      : record.state === "failed"
      ? banner(`Failed: its last step failed${lastStep?.detail ? `: ${esc(lastStep.detail)}` : ""}.`, "warn")
      : record.state === "finished"
      ? banner(`Finished${lastStep?.outcome === "failed" ? `, its last step failed: ${esc(lastStep.detail ?? "")}` : lastStep?.detail ? `, saying: “${esc(lastStep.detail)}”` : ""}.`, lastStep?.outcome === "failed" ? "warn" : "ok")
      : record.state === "running"
        ? banner(steps.length ? "In a step, in its container." : "Starting: its first step is queued.", "ok")
        : open.length
          ? banner("Parked: nothing runs for it until what it waits on comes.", "ok")
          : waits.some((w) => w.state !== "open" && !w.deliveredAt && w.nextDeliveryAt)
            ? banner("Parked: what it waited on came, and it resumes in a new container next.", "ok")
            : banner("Parked: what it waited on came, but could not be delivered to it.", "warn");
  const viewCard = renderViewCard(record, waits, browserSettings, viewNow);
  const asks = open
    .map((w) => {
      // A browser run's held question is answered in its remote view (Done).
      if (w.name === "ask_owner" && viewCard && w.holdUntil !== null) return "";
      if (w.name === "ask_owner") return `<section class="card"><h2>It asks you</h2>${renderAnswerForm(runId, w)}<p class="small muted">If no answer comes by ${when(w.timeoutAt)}, ${nextStep(w.nextStep)}.</p></section>`;
      if (w.name === "await_email" && w.mail) {
        return `<section class="card"><h2>It waits for an email</h2><p>Send a mail with a ${esc(w.mail.kind)} to ${addresses.map((a) => `<span class="mono">${esc(a)}</span>`).join(" or ") || "your app mail address"} from ${esc(w.mail.expects.from.join(", "))}${w.mail.expects.subject ? `, its subject holding “${esc(w.mail.expects.subject)}”` : ""}.</p><p class="small muted">If none comes by ${when(w.timeoutAt)}, ${nextStep(w.nextStep)}.</p></section>`;
      }
      return "";
    })
    .join("");
  const stuck = waits
    .filter((w) => !isOver(record.state) && w.state !== "open" && w.state !== "ended" && !w.deliveredAt && !w.nextDeliveryAt)
    .map(
      (w) =>
        `${blocked && blockedNoticeHtml(w.lastError) ? "" : banner(`Delivering ${esc(w.name)}'s result failed ${w.failedDeliveries} times: ${esc(w.lastError ?? "")}`, "warn", "alert")}<form method="post"><input type="hidden" name="action" value="deliver-again"><input type="hidden" name="run" value="${esc(runId)}"><input type="hidden" name="call" value="${esc(w.callId)}"><button type="submit" class="btn">Deliver again</button></form>`,
    )
    .join("");
  const result = (r: WaitRecord["result"]) =>
    r ? `<ul class="result">${Object.entries(r).map(([k, v]) => `<li><span class="mono nowrap">${esc(k)}</span>: ${esc(typeof v === "string" ? v : JSON.stringify(v))}</li>`).join("")}</ul>` : "–";
  const waitRows = waits
    .map(
      (w) =>
        `<tr><td data-l="Tool" class="mono nowrap">${esc(w.name)}</td><td data-l="What">${waitSummary(w)}</td><td data-l="Opened">${when(w.openedAt)}</td><td data-l="Gives up">${when(w.timeoutAt)}, then ${nextStep(w.nextStep)}</td><td data-l="State">${waitState(w, isOver(record.state))}</td><td data-l="Result">${result(w.result)}</td></tr>`,
    )
    .join("");
  const stepRows = steps
    .map(
      (s, i) =>
        `<tr><td data-l="Step">${i + 1}. ${s.kind === "start" ? "start" : `resume <span class="mono">${esc(s.callId ?? "")}</span>`}</td><td data-l="Image tag" class="mono nowrap">${esc(s.imageTag)}</td><td data-l="Prompts" class="mono nowrap">${esc(s.prompts ?? "–")}</td><td data-l="Versions met" class="mono">${stepVersions(s)}</td><td data-l="Started">${when(s.startedAt)}</td><td data-l="Ended">${when(s.endedAt)}</td><td data-l="Container start"${s.refusal === null ? ' class="nowrap"' : ""}>${containerStart(s)}</td><td data-l="Memory" class="nowrap">${containerMemory(s)}</td><td data-l="Outcome">${esc(s.outcome ?? "in its container")}</td><td data-l="Detail">${esc(s.detail ?? "–")}</td></tr>`,
    )
    .join("");
  const stepOf = (at: string): string => {
    const i = steps.findIndex((s, n) => at >= s.startedAt && (s.endedAt === null || at <= s.endedAt || n === steps.length - 1));
    return i < 0 ? "–" : String(i + 1);
  };
  const callRows = calls
    .map(
      (c) =>
        `<tr><td data-l="At">${when(c.at)}</td><td data-l="In step">${stepOf(c.at)}</td><td data-l="Task" class="mono nowrap">${esc(c.task)}</td><td data-l="Model" class="mono">${esc(c.model)}</td><td data-l="Status">${c.status}</td><td data-l="Input tokens">${c.input_tokens + c.cached_input_tokens}</td><td data-l="Output tokens">${c.output_tokens}</td><td data-l="Cost">$${c.cost_usd.toFixed(6)}</td></tr>`,
    )
    .join("");
  const table = (head: string[], rows: string, none: string) =>
    rows ? `<div class="tbl-wrap"><table class="stackable"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="small muted">${none}</p>`;
  return `<p><a href="${REPLY_CONTROL_PATH}">All runs</a></p>
<h2>${typeName(record.type)} <span class="small muted mono">${esc(runId)}</span></h2>
${status}${stuck}${viewCard}${asks}${sitting}
<section class="card"><h2>Record</h2><p class="small">Started on image tag <span class="mono">${esc(record.imageTag)}</span>, prompts <span class="mono">${esc(record.promptVersion ?? "not yet reported")}</span>, at ${when(record.createdAt)}. It resumes on this tag whatever tag new runs start on.</p>${browserLine(record, browserSettings)}<p class="small">${storageVersion(storageSteps)}</p>
<h2>What it waited on</h2>${table(["Tool", "What", "Opened", "Gives up", "State", "Result"], waitRows, "Nothing yet.")}
<h2>Its steps, each in its own container</h2><p class="small muted">Versions met: the seam, ADK and Chrome versions the step's image reported. Container start: from the start request to the image's first answer, timed by the Worker. Memory: the instance type the step asked for, at Cloudflare's published size. Cloudflare's container API reports neither to the Worker.</p>${table(["Step", "Image tag", "Prompts", "Versions met", "Started", "Ended", "Container start", "Memory", "Outcome", "Detail"], stepRows, "None yet.")}
<h2>Its model calls</h2><p class="small muted">From the usage ledger. A resumed step replays the earlier calls from the run's record; it does not make them again.</p>${table(["At", "In step", "Task", "Model", "Status", "Input tokens", "Output tokens", "Cost"], callRows, "None yet.")}
<h2>Its moves</h2><p class="small mono">${moves.map((m) => `${when(m.at)}: ${esc(m.from ?? "–")} → ${esc(m.to)}`).join("<br>")}</p>
<details class="more"><summary>The whole record</summary><pre>${esc(JSON.stringify(view, null, 2))}</pre></details></section>`;
}

// A run's page refreshes while something is under way that ends by itself:
// a step, or a delivery that is due.
const underWay = (view: RunView): boolean =>
  view.record.state === "running" || (view.record.state === "parked" && view.waits.some((w) => w.state !== "open" && !w.deliveredAt && w.nextDeliveryAt !== null));

async function renderHome(env: ReplyControlEnv, userId: string, notice: string, now: Date): Promise<string> {
  const [addresses, listings, linkedin] = await Promise.all([readAddresses(env.DB, userId), env.CHIEF.getByName(userId).runs(userId), renderLinkedInView(env, userId, "home", now)]);
  const runs: ListedRun[] = await Promise.all(
    listings.slice(0, LISTED_RUNS).map(async (listing) => {
      const stub = runStubFor(env, userId, listing.runId);
      const [record, waits] = await Promise.all([stub.record(), stub.waits()]);
      return { listing, record, waits };
    }),
  );
  return page(
    "Runs",
    `<h2>Runs and replies</h2>
<p>Start a proof run, answer what it asks, and read its record. Each step of a run runs in its own container, on the image tag the run started on, and nothing runs while it waits.</p>
${notice}${linkedin}${renderStartForms(addresses)}${renderRunsList(runs, listings.length)}${renderAddresses(addresses)}`,
  );
}

// A run's LinkedIn sitting section, when the run is a sitting.
async function renderSittingOf(env: ReplyControlEnv, userId: string, runId: string, now: Date): Promise<string> {
  const chief = env.CHIEF.getByName(userId);
  const [state, record] = await Promise.all([chief.linkedin(userId, now), chief.linkedinRecord(userId)]);
  const sitting = record.sittings.find((s) => s.runId === runId);
  return sitting ? renderSittingCard(state, sitting, record.events.filter((e) => e.runId === runId), now) : "";
}

export interface ReplyControlDeps {
  userId: string;
  now?: () => Date;
}

export async function handleReplyControl(request: Request, env: ReplyControlEnv, deps: ReplyControlDeps): Promise<Response> {
  const url = new URL(request.url);
  const { userId } = deps;
  const now = deps.now ?? (() => new Date());
  if (request.method === "GET") {
    const runId = url.searchParams.get("run");
    const said = url.searchParams.get("said") ?? "";
    if (runId === null) return html(await renderHome(env, userId, "", now()));
    try {
      await ownRun(env, userId, runId);
      const screenshot = url.searchParams.get("screenshot");
      if (screenshot !== null) return await readScreenshot(env, userId, runId, screenshot);
      const view = await readRunView(env, userId, runId);
      // "Started" and "Answered" say what is under way, and go once it is
      // done; "already" and "ended" stay, since they are about the answer just sent.
      const aboutAnswer = said === "already" || said === "ended" || said === "no-browser";
      const notice = SAID[said] && (aboutAnswer || underWay(view)) ? banner(SAID[said]!, aboutAnswer ? "warn" : "ok") : "";
      const [addresses, sitting] = await Promise.all([readAddresses(env.DB, userId), renderSittingOf(env, userId, runId, now())]);
      return html(page("Run", `${notice}${renderRun(view, addresses, sitting)}`, underWay(view)));
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return html(page("Run", `${banner(esc(error.message), "warn", "alert")}<p><a href="${REPLY_CONTROL_PATH}">All runs</a></p>`), 404);
    }
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
  const form = await request.formData();
  const action = form.get("action");
  const back = (query: string) => new Response(null, { status: 303, headers: { location: `${url.origin}${REPLY_CONTROL_PATH}${query}` } });
  if (action === "linkedin-switch" || action === "linkedin-solved") {
    const view = textField(form.get("view"));
    const where = view === "home" ? "home" : RUN_ID.test(view) ? view : "home";
    const inPage = request.headers.get("x-in-page") === "1";
    let notice = "";
    try {
      if (where !== "home") await ownRun(env, userId, where);
      await actOnLinkedIn(env, userId, form, now());
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      notice = banner(esc(error.message), "warn", "alert");
    }
    if (inPage) return html(await renderLinkedInView(env, userId, where, now(), notice), notice ? 400 : 200);
    if (notice) return html(await renderHome(env, userId, notice, now()), 400);
    return back(where === "home" ? `#${LINKEDIN_CARD_ID}` : `?run=${encodeURIComponent(where)}`);
  }
  try {
    if (action === "start") return back(`?run=${encodeURIComponent(await startProof(env, userId, form))}&said=started`);
    if (action === "answer") {
      const { runId, said } = await answerRun(env, userId, form);
      return back(`?run=${encodeURIComponent(runId)}&said=${said}`);
    }
    if (action === "deliver-again") return back(`?run=${encodeURIComponent(await deliverRunAgain(env, userId, form))}&said=again`);
    if (action === "view-link") return new Response(null, { status: 303, headers: { location: `${url.origin}${await viewLink(env, userId, form)}` } });
    if (action === "add-address") {
      await addAddress(env.DB, userId, form, now());
      return back("");
    }
    if (action === "remove-address") {
      await removeAddress(env.DB, userId, form);
      return back("");
    }
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return html(await renderHome(env, userId, banner(esc(error.message), "warn", "alert"), now()), 400);
  }
  return new Response(null, { status: 400 });
}
