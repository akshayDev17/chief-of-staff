// A run's waiting records and effect keys (design-v3 2.5, 2.6; ADR-012; T22),
// kept in its own `Run` object's storage (the `waits` and `effects` tables of
// its third storage step, run.ts), and the routes its container reaches them
// by on `sessions.cos`.
//
// Each of the four waiting tools (agent/cos_agent/waits.py) is an ADK
// long-running call. When the agent calls one, the tool opens a waiting
// record here, naming the call; the record gets its timeout and its defined
// next step from WAIT_POLICIES, in code, never from the model. The run then
// parks, and its container stops. A reply, a matching mail, or the timeout
// closes the record and stores its result in the same write, so a record
// closes once: a second reply finds it closed and changes nothing. The `Run`
// object then delivers that result to the agent, in a new container on the
// run's own image tag, as the function response of the same call
// (`deliveredBy: "resume"`). An `ask_owner` with a live page first holds the
// container open for the hold time (L17): the tool long-polls its record, and
// an answer in that time reaches it there (`deliveredBy: "live"`). Either way
// the result is delivered once: whichever path takes it marks it delivered in
// one write. A record still open when its run finishes is closed then, ended,
// with nothing to deliver.
//
// Effect keys: a tool that acts on the outside world claims its key before
// acting and records the outcome after (agent/cos_agent/effects.py). A key
// claimed again is not acted on twice: it answers with the outcome, or
// "unconfirmed" when none was recorded, which is left for the confirmation
// path rather than retried (design-v3 2.6, 5.5).
//
// sessions.cos, beside the session routes (sessions.ts), JSON bodies:
//   POST /v1/waits        {callId, invocationId, name, args, hold?} -> 200 {wait} | 400 | 409
//   GET  /v1/waits/<call>?waitSeconds=<n>   -> 200 {closed: true, result} | {closed: false, holding} | 404
//   POST /v1/effects/<key>                  -> 200 {state: "new"} | {state: "done", outcome} | {state: "unconfirmed", startedAt}
//   PUT  /v1/effects/<key> {outcome}        -> 200 {state: "done", outcome} | 404 | 409
// A poll is held at most POLL_HOLD_MAX_SECONDS, and answers at once when the
// record is closed or holds no live page. Every refusal is {error: <reason>}
// with a 4xx.

import { MAIL_KINDS, type MailExpect, type MailKind } from "../mail/match";

// Arguments, results and outcomes are JSON, typed two levels deep so they
// cross a Durable Object call (a recursive type is too deep for its RPC
// types). The waiting tools' arguments and results are flat.
type JsonScalar = string | number | boolean | null;
export type JsonValue = JsonScalar | JsonScalar[] | { [key: string]: JsonScalar | JsonScalar[] };
export type JsonObject = { [key: string]: JsonValue };

export const WAIT_NAMES = ["ask_owner", "await_email", "await_acceptance", "await_reply"] as const;
export type WaitName = (typeof WAIT_NAMES)[number];

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// L17: how long a form is held open for an answer during a browser run
// (design-v3 13.5).
export const HOLD_SECONDS = 10 * MINUTE;

export interface WaitPolicy {
  // The longest the wait lasts before its next step. A run started with a
  // shorter timeout (the reply control's short-timeout proof) uses that.
  timeoutSeconds: number;
  // What the run does when the wait times out, as the timeout's function
  // response tells the agent.
  nextStep: string;
  // Whether it may hold a live page open for the hold time first.
  holds: boolean;
}

// The starting values. L13 and L14 are the owner's (design-v3 13.5); the
// `ask_owner` and `await_email` timeouts are T22's, for the owner to change:
// a question unanswered for a week stops the run, and a mail that has not
// come within an hour turns into a question to the user, who can paste the
// code or link (the inbox alert, design-v3 6.6), until M6 sets that wait from
// the measured delay.
export const WAIT_POLICIES: Record<WaitName, WaitPolicy> = {
  ask_owner: { timeoutSeconds: 7 * DAY, nextStep: "stop", holds: true },
  await_email: { timeoutSeconds: 1 * HOUR, nextStep: "ask_owner", holds: false },
  // L14: an invitation still pending after three weeks is withdrawn.
  await_acceptance: { timeoutSeconds: 21 * DAY, nextStep: "withdraw", holds: false },
  // L13: one follow-up after seven days; after the follow-up, the thread closes.
  await_reply: { timeoutSeconds: 7 * DAY, nextStep: "follow_up", holds: false },
};

// The longest any wait lasts, and so the longest a tag stays in use by a
// parked run (design-v3 2.6).
export const LONGEST_WAIT_SECONDS = Math.max(...Object.values(WAIT_POLICIES).map((p) => p.timeoutSeconds));

export const POLL_HOLD_MAX_SECONDS = 25;

// A delivery that fails (the resume step failed, or its container did not
// start) is tried again after each of these, then left for the reply control.
export const DELIVERY_RETRY_SECONDS = [60, 10 * MINUTE, HOUR] as const;

export type WaitState = "open" | "answered" | "timed_out" | "ended";
export type ClosedBy = "reply" | "mail" | "timeout" | "finish";
export type DeliveredBy = "live" | "resume";

export interface WaitRecord {
  callId: string;
  invocationId: string;
  name: WaitName;
  // The call's arguments, as the model gave them.
  args: JsonObject;
  // await_email only: the kind of mail and the senders it may come from.
  mail: { kind: MailKind; expects: MailExpect } | null;
  nextStep: string;
  openedAt: string;
  // While the container is held open for an answer (L17).
  holdUntil: string | null;
  timeoutAt: string;
  state: WaitState;
  // The function response, stored in the same write that closes the record.
  result: JsonObject | null;
  closedAt: string | null;
  closedBy: ClosedBy | null;
  deliveredAt: string | null;
  deliveredBy: DeliveredBy | null;
  // Resume attempts that failed, the last one's reason, and when the next is due.
  failedDeliveries: number;
  lastError: string | null;
  nextDeliveryAt: string | null;
}

export class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

type WaitRow = {
  call_id: string;
  invocation_id: string;
  name: WaitName;
  args: string;
  mail: string | null;
  next_step: string;
  opened_at: string;
  hold_until: string | null;
  timeout_at: string;
  state: WaitState;
  result: string | null;
  closed_at: string | null;
  closed_by: ClosedBy | null;
  delivered_at: string | null;
  delivered_by: DeliveredBy | null;
  failed_deliveries: number;
  last_error: string | null;
  next_delivery_at: string | null;
};

const toWait = (r: WaitRow): WaitRecord => ({
  callId: r.call_id,
  invocationId: r.invocation_id,
  name: r.name,
  args: JSON.parse(r.args) as JsonObject,
  mail: r.mail ? (JSON.parse(r.mail) as WaitRecord["mail"]) : null,
  nextStep: r.next_step,
  openedAt: r.opened_at,
  holdUntil: r.hold_until,
  timeoutAt: r.timeout_at,
  state: r.state,
  result: r.result ? (JSON.parse(r.result) as JsonObject) : null,
  closedAt: r.closed_at,
  closedBy: r.closed_by,
  deliveredAt: r.delivered_at,
  deliveredBy: r.delivered_by,
  failedDeliveries: r.failed_deliveries,
  lastError: r.last_error,
  nextDeliveryAt: r.next_delivery_at,
});

// The `waits` and `effects` tables (the `Run` object's third storage step).
export function createWaitTables(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE waits (
    call_id TEXT PRIMARY KEY,
    invocation_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (name IN ('ask_owner', 'await_email', 'await_acceptance', 'await_reply')),
    args TEXT NOT NULL,
    mail TEXT,
    next_step TEXT NOT NULL,
    opened_at TEXT NOT NULL,
    hold_until TEXT,
    timeout_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'timed_out', 'ended')),
    result TEXT,
    closed_at TEXT,
    closed_by TEXT CHECK (closed_by IN ('reply', 'mail', 'timeout', 'finish')),
    delivered_at TEXT,
    delivered_by TEXT CHECK (delivered_by IN ('live', 'resume')),
    failed_deliveries INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_delivery_at TEXT,
    CHECK ((state = 'open') = (result IS NULL))
  )`);
  sql.exec(`CREATE TABLE effects (
    key TEXT PRIMARY KEY,
    claimed_at TEXT NOT NULL,
    outcome TEXT,
    done_at TEXT
  )`);
}

export const readWait = (sql: SqlStorage, callId: string): WaitRecord | undefined => {
  const row = sql.exec<WaitRow>("SELECT * FROM waits WHERE call_id = ?", callId).toArray()[0];
  return row ? toWait(row) : undefined;
};

export const readWaits = (sql: SqlStorage): WaitRecord[] => sql.exec<WaitRow>("SELECT * FROM waits ORDER BY opened_at, call_id").toArray().map(toWait);

export interface OpenWait {
  callId: string;
  invocationId: string;
  name: string;
  args: JsonObject;
  // The agent holds a live page it can keep open for the answer.
  hold?: boolean;
}

// What the run itself sets for its waits: the mail it may hear from, and a
// timeout shorter than the policy's.
export interface RunWaitFacts {
  mail: MailExpect | null;
  timeoutSeconds: number | null;
}

const MAX_ARGS_BYTES = 16_000;
const ID = /^[A-Za-z0-9._:-]{1,120}$/;

export function readOpenWait(body: unknown): OpenWait {
  if (!isObject(body)) throw new Refusal(400, "the body must be a JSON object");
  const { callId, invocationId, name, args, hold } = body;
  if (typeof callId !== "string" || !ID.test(callId)) throw new Refusal(400, "callId must be the call's id");
  if (typeof invocationId !== "string" || !ID.test(invocationId)) throw new Refusal(400, "invocationId must be the call's invocation id");
  if (typeof name !== "string") throw new Refusal(400, "name must be one of the waiting tools");
  if (!isObject(args)) throw new Refusal(400, "args must be an object");
  if (hold !== undefined && typeof hold !== "boolean") throw new Refusal(400, "hold must be true or false");
  return { callId, invocationId, name, args: args as JsonObject, ...(hold !== undefined ? { hold } : {}) };
}

const isWaitName = (name: string): name is WaitName => (WAIT_NAMES as readonly string[]).includes(name);

const later = (at: Date, seconds: number): string => new Date(at.getTime() + seconds * 1000).toISOString();

// The same call: its id, invocation and tool. Its arguments are not
// compared: the step's reply carries the model's own, which may hold more
// than the tool took.
const sameOpen = (existing: WaitRecord, input: OpenWait): boolean => existing.invocationId === input.invocationId && existing.name === input.name;

// Opens the call's waiting record, or returns it as it is when the same call
// opens it again (the tool, then the step's own reply). Another call under
// the same id is refused.
export function openWait(sql: SqlStorage, input: OpenWait, run: RunWaitFacts, now: Date): WaitRecord {
  if (!isWaitName(input.name)) throw new Refusal(400, `${input.name} is not one of the waiting tools (${WAIT_NAMES.join(", ")})`);
  const argsText = JSON.stringify(input.args);
  if (new TextEncoder().encode(argsText).byteLength > MAX_ARGS_BYTES) throw new Refusal(400, `a wait's arguments are at most ${MAX_ARGS_BYTES} bytes`);
  const existing = readWait(sql, input.callId);
  if (existing) {
    if (!sameOpen(existing, input)) throw new Refusal(409, `call ${input.callId} is already waiting as another call`);
    return existing;
  }
  const policy = WAIT_POLICIES[input.name];
  const timeout = run.timeoutSeconds ? Math.min(policy.timeoutSeconds, run.timeoutSeconds) : policy.timeoutSeconds;
  let mail: WaitRecord["mail"] = null;
  if (input.name === "await_email") {
    const kind = input.args.kind ?? "code";
    if (typeof kind !== "string" || !(MAIL_KINDS as readonly string[]).includes(kind)) throw new Refusal(400, `await_email's kind is one of ${MAIL_KINDS.join(", ")}`);
    if (!run.mail) throw new Refusal(409, "this run expects no mail: the senders a run may hear from are set when it starts");
    mail = { kind: kind as MailKind, expects: run.mail };
  }
  const nextStep = input.name === "await_reply" && input.args.followed_up === true ? "close_thread" : policy.nextStep;
  const holdUntil = input.hold === true && policy.holds ? later(now, Math.min(HOLD_SECONDS, timeout)) : null;
  sql.exec(
    "INSERT INTO waits (call_id, invocation_id, name, args, mail, next_step, opened_at, hold_until, timeout_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')",
    input.callId,
    input.invocationId,
    input.name,
    argsText,
    mail ? JSON.stringify(mail) : null,
    nextStep,
    now.toISOString(),
    holdUntil,
    later(now, timeout),
  );
  return readWait(sql, input.callId)!;
}

// Closes an open record with its result, in one write, its delivery due at
// once; closed because its run finished, it is ended and delivered never.
// Undefined when the record was already closed: nothing changes.
const CLOSED_AS: Record<ClosedBy, WaitState> = { reply: "answered", mail: "answered", timeout: "timed_out", finish: "ended" };

export function closeWait(sql: SqlStorage, callId: string, result: JsonObject, by: ClosedBy, now: Date): WaitRecord | undefined {
  const state = CLOSED_AS[by];
  const at = now.toISOString();
  const changed = sql
    .exec<{ call_id: string }>(
      "UPDATE waits SET state = ?, result = ?, closed_at = ?, closed_by = ?, next_delivery_at = ? WHERE call_id = ? AND state = 'open' RETURNING call_id",
      state,
      JSON.stringify(result),
      at,
      by,
      state === "ended" ? null : at,
      callId,
    )
    .toArray();
  return changed.length ? readWait(sql, callId) : undefined;
}

export const timedOutResult = (wait: WaitRecord, now: Date): JsonObject => ({
  status: "timed_out",
  next_step: wait.nextStep,
  waited_seconds: Math.round((now.getTime() - Date.parse(wait.openedAt)) / 1000),
});

// Open records past their timeout, oldest first.
export const dueTimeouts = (sql: SqlStorage, now: Date): WaitRecord[] =>
  sql.exec<WaitRow>("SELECT * FROM waits WHERE state = 'open' AND timeout_at <= ? ORDER BY timeout_at, call_id", now.toISOString()).toArray().map(toWait);

// The closed record whose result is next to go to the agent, if it is due.
// A record whose retries are spent has no time set and is not due.
export const dueDelivery = (sql: SqlStorage, now: Date): WaitRecord | undefined => {
  const row = sql
    .exec<WaitRow>(
      "SELECT * FROM waits WHERE state != 'open' AND delivered_at IS NULL AND next_delivery_at IS NOT NULL AND next_delivery_at <= ? ORDER BY next_delivery_at, call_id LIMIT 1",
      now.toISOString(),
    )
    .toArray()[0];
  return row ? toWait(row) : undefined;
};

// When the object next has something to do for its waits: a timeout, or a
// delivery (only while the run is parked; a running run's step delivers
// nothing, and a closed record waits for the run to park).
export function nextWaitTime(sql: SqlStorage, parked: boolean): number | undefined {
  const timeout = sql.exec<{ at: string | null }>("SELECT MIN(timeout_at) AS at FROM waits WHERE state = 'open'").toArray()[0]?.at ?? null;
  const delivery = parked
    ? (sql.exec<{ at: string | null }>("SELECT MIN(next_delivery_at) AS at FROM waits WHERE state != 'open' AND delivered_at IS NULL").toArray()[0]?.at ?? null)
    : null;
  const ms = [timeout, delivery].filter((t): t is string => t !== null).map((t) => Date.parse(t));
  return ms.length ? Math.min(...ms) : undefined;
}

// Marks a closed record's result delivered, once. False when it already was.
export const markDelivered = (sql: SqlStorage, callId: string, by: DeliveredBy, now: Date): boolean =>
  sql
    .exec<{ call_id: string }>(
      "UPDATE waits SET delivered_at = ?, delivered_by = ?, next_delivery_at = NULL WHERE call_id = ? AND state != 'open' AND delivered_at IS NULL RETURNING call_id",
      now.toISOString(),
      by,
      callId,
    )
    .toArray().length > 0;

// A delivery that failed: tried again after the next retry delay, or, when
// they are spent, left undelivered with no time set (the reply control's
// Deliver again sets one). A result already delivered is left as it is.
// `retry` false: the failure would come again as it is (every model the
// task has saved is blocked by the user's settings), so no delivery is due
// until Deliver again.
export function markDeliveryFailed(sql: SqlStorage, callId: string, error: string, now: Date, retry = true): WaitRecord | undefined {
  const wait = readWait(sql, callId);
  if (!wait || wait.deliveredAt) return wait;
  const failed = wait.failedDeliveries + 1;
  const delay = retry ? DELIVERY_RETRY_SECONDS[failed - 1] : undefined;
  sql.exec(
    "UPDATE waits SET failed_deliveries = ?, last_error = ?, next_delivery_at = ? WHERE call_id = ?",
    failed,
    error.slice(0, 500),
    delay === undefined ? null : later(now, delay),
    callId,
  );
  return readWait(sql, callId);
}

// A finished run's closed records whose results never reached it: no
// delivery is due any more.
export const stopDeliveries = (sql: SqlStorage): void => {
  sql.exec("UPDATE waits SET next_delivery_at = NULL WHERE state != 'open' AND delivered_at IS NULL");
};

// The reply control's Deliver again, for a record whose retries are spent.
export function deliverAgain(sql: SqlStorage, callId: string, now: Date): WaitRecord | undefined {
  const wait = readWait(sql, callId);
  if (!wait || wait.state === "open" || wait.state === "ended" || wait.deliveredAt) return undefined;
  sql.exec("UPDATE waits SET next_delivery_at = ? WHERE call_id = ?", now.toISOString(), callId);
  return readWait(sql, callId);
}

// What the container sees of its record.
export const waitView = (w: WaitRecord) => ({
  callId: w.callId,
  name: w.name,
  state: w.state,
  holdUntil: w.holdUntil,
  timeoutAt: w.timeoutAt,
  nextStep: w.nextStep,
  ...(w.result ? { result: w.result } : {}),
});

export type PollReply = { closed: true; result: JsonObject } | { closed: false; holding: boolean };

export type EffectClaim = { state: "new" } | { state: "done"; outcome: JsonValue } | { state: "unconfirmed"; startedAt: string };

const KEY = /^[A-Za-z0-9._:/-]{1,200}$/;

export function claimEffect(sql: SqlStorage, key: string, now: Date): EffectClaim {
  if (!KEY.test(key)) throw new Refusal(400, "an effect key is 1 to 200 letters, digits and . _ : / -");
  const row = sql.exec<{ claimed_at: string; outcome: string | null }>("SELECT claimed_at, outcome FROM effects WHERE key = ?", key).toArray()[0];
  if (!row) {
    sql.exec("INSERT INTO effects (key, claimed_at) VALUES (?, ?)", key, now.toISOString());
    return { state: "new" };
  }
  return row.outcome === null ? { state: "unconfirmed", startedAt: row.claimed_at } : { state: "done", outcome: JSON.parse(row.outcome) as JsonValue };
}

export function recordEffect(sql: SqlStorage, key: string, outcome: JsonValue, now: Date): EffectClaim {
  const row = sql.exec<{ outcome: string | null }>("SELECT outcome FROM effects WHERE key = ?", key).toArray()[0];
  if (!row) throw new Refusal(404, `effect ${key} was never claimed`);
  const text = JSON.stringify(outcome);
  if (text === undefined || text.length > MAX_ARGS_BYTES) throw new Refusal(400, `an outcome is JSON of at most ${MAX_ARGS_BYTES} characters`);
  if (row.outcome !== null && row.outcome !== text) throw new Refusal(409, `effect ${key} already records another outcome`);
  sql.exec("UPDATE effects SET outcome = ?, done_at = COALESCE(done_at, ?) WHERE key = ?", text, now.toISOString(), key);
  return { state: "done", outcome };
}

export interface EffectRecord {
  key: string;
  claimedAt: string;
  outcome: JsonValue;
  doneAt: string | null;
}

export const readEffects = (sql: SqlStorage): EffectRecord[] =>
  sql
    .exec<{ key: string; claimed_at: string; outcome: string | null; done_at: string | null }>("SELECT * FROM effects ORDER BY claimed_at, key")
    .toArray()
    .map((r) => ({ key: r.key, claimedAt: r.claimed_at, outcome: r.outcome === null ? null : (JSON.parse(r.outcome) as JsonValue), doneAt: r.done_at }));

// The run's side of the routes: the `Run` object.
export interface WaitRoutes {
  open(input: OpenWait): Promise<WaitRecord>;
  poll(callId: string, waitSeconds: number): Promise<PollReply>;
  claim(key: string): EffectClaim;
  record(key: string, outcome: JsonValue): EffectClaim;
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

async function readBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new Refusal(400, "the body must be JSON");
  }
}

const WAIT_PATH = /^\/v1\/waits(?:\/([^/]+))?$/;
const EFFECT_PATH = /^\/v1\/effects\/([^/]+)$/;

export const isWaitPath = (pathname: string): boolean => WAIT_PATH.test(pathname) || EFFECT_PATH.test(pathname);

// The container's requests for its waiting records and effect keys.
export async function handleWaitRequest(request: Request, routes: WaitRoutes): Promise<Response> {
  try {
    const url = new URL(request.url);
    const wait = WAIT_PATH.exec(url.pathname);
    if (wait) {
      if (wait[1] === undefined) {
        if (request.method !== "POST") throw new Refusal(405, "use POST");
        return json({ wait: waitView(await routes.open(readOpenWait(await readBody(request)))) });
      }
      if (request.method !== "GET") throw new Refusal(405, "use GET");
      const raw = url.searchParams.get("waitSeconds");
      const seconds = raw === null ? 0 : Number(raw);
      if (!Number.isFinite(seconds) || seconds < 0) throw new Refusal(400, "waitSeconds must be a number of seconds, 0 or more");
      return json(await routes.poll(decodeURIComponent(wait[1]), Math.min(seconds, POLL_HOLD_MAX_SECONDS)));
    }
    const effect = EFFECT_PATH.exec(url.pathname);
    if (!effect) throw new Refusal(404, "no such path");
    const key = decodeURIComponent(effect[1]!);
    if (request.method === "POST") return json(routes.claim(key));
    if (request.method === "PUT") {
      const body = await readBody(request);
      if (!isObject(body) || !("outcome" in body)) throw new Refusal(400, "the body is {outcome}");
      return json(routes.record(key, body.outcome as JsonValue));
    }
    throw new Refusal(405, "use POST or PUT");
  } catch (error) {
    if (error instanceof Refusal) return json({ error: error.message }, error.status);
    throw error;
  }
}
