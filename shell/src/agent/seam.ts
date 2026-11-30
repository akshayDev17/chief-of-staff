// The Worker's side of the seam with the agent image (design-v3 2.4: "small
// and fixed"; ADR-017). The `Run` object sends a step, start or resume; the
// image answers with what it did and, if it stopped to wait, the call it
// waits on. The image's side is agent/cos_agent/seam.py, and both sides'
// tests read the same examples, testdata/seam/v<N>/.
//
//   ACCEPTED_SEAMS                                    every version this Worker speaks
//   decodeInfo(body) -> AgentInfo                      GET /v1/info, the readiness probe too
//   encodeRunRequest(seam, run, step, seq) -> body    POST /v1/run
//   decodeRunSent(seam, body) -> RunSent              its answer: the reply (seam 1), or accepted (seam 2)
//   decodeRunReply(seam, body) -> RunReply            a step's reply
//   encodeCheckRequest(seam) -> body                  POST /v1/check
//   decodeCheckReply(seam, body) -> CheckReply
//
// Seam 1 (M3): /v1/run answers with the step's reply when the step ends.
// Seam 2 (T27): /v1/info also names the image's Chrome version; a run request
// names the step's number (`step`), and /v1/run answers `accepted` at once,
// or a failed reply (`busy`) when a step is already running. The step's
// reply then comes over sessions.cos (src/objects/steps.ts), so a step is not
// bound to the alarm call that sent it.
//
// Every Worker release keeps every version an image it may still start
// speaks: the previous image tag, and any tag a parked run started on (T22).
// A new version is added beside the old one, in a Worker release deployed
// before the image that speaks it, and leaves only once no kept image tag
// speaks it. A body in no version this Worker speaks, or not in the shape
// of its version, is a SeamMismatch, never guessed at.

// accepted-seams.json is the one list: the release pipelines read it too
// (`seamsRefused` in scripts/agent-images.mjs release-config, and the seam
// check in .github/workflows/release-agent.yml), refusing a Worker that would
// not speak a kept image's seam, and an image whose seam this Worker does not
// speak.
import accepted from "./accepted-seams.json";

export type SeamVersion = 1 | 2;
export const ACCEPTED_SEAMS = accepted as readonly SeamVersion[];

// The step's reply comes on sessions.cos, not as /v1/run's answer.
export const stepRepliesLater = (seam: SeamVersion): boolean => seam >= 2;

export class SeamMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeamMismatch";
  }
}

export interface AgentInfo {
  seam: SeamVersion;
  // The tag the image was built with, and its prompt set's label.
  image: string;
  prompts: string;
  adk: string;
  // The image's Chrome version (seam 2); null for a seam 1 image, which
  // names none.
  chrome: string | null;
}

export interface RunIdentity {
  // The run's id, also its ADK session id; the user it belongs to; its kind.
  id: string;
  user: string;
  type: string;
}

export type RunStep =
  | { start: { text: string } }
  // The waiting call this answers, as the reply that parked the run named it.
  | { resume: { invocationId: string; callId: string; name: string; response: Record<string, unknown> } };

export interface WaitingCall {
  invocationId: string;
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

export type FailureKind = "bad_request" | "model_refused" | "busy" | "agent_error";

interface Said {
  image: string;
  prompts: string;
}

export type RunReply =
  | (Said & { outcome: "finished"; text?: string })
  | (Said & { outcome: "waiting"; waiting: WaitingCall })
  | (Said & { outcome: "failed"; error: { kind: FailureKind; message: string } });

export interface Reached {
  status?: number;
  error?: string;
}

export interface CheckReply extends Said {
  // Each of the five names and what it answered; a public host outside them,
  // which must not answer.
  names: Record<string, Reached>;
  internet: Record<string, Reached>;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";

function need(cond: boolean, what: string): asserts cond {
  if (!cond) throw new SeamMismatch(what);
}

function said(body: Json, seam: SeamVersion, what: string): Said {
  need(body.seam === seam, `${what}: seam ${String(body.seam)}, expected ${seam}`);
  need(isString(body.image) && isString(body.prompts), `${what}: no image tag or prompt label`);
  return { image: body.image, prompts: body.prompts };
}

export const acceptsSeam = (seam: unknown): seam is SeamVersion => (ACCEPTED_SEAMS as readonly unknown[]).includes(seam);

export function decodeInfo(body: unknown): AgentInfo {
  need(isObject(body), "info: not an object");
  need(acceptsSeam(body.seam), `info: seam ${String(body.seam)} is not one this Worker speaks (${ACCEPTED_SEAMS.join(", ")})`);
  const { image, prompts } = said(body, body.seam, "info");
  need(isString(body.adk), "info: no ADK version");
  if (body.seam === 1) return { seam: 1, image, prompts, adk: body.adk, chrome: null };
  need(isString(body.chrome) && body.chrome.length > 0, "info: no Chrome version");
  return { seam: body.seam, image, prompts, adk: body.adk, chrome: body.chrome };
}

// The run request: the run, and either a start or a resume; from seam 2,
// the step's number too, which its hold and reply name.
export function encodeRunRequest(seam: SeamVersion, run: RunIdentity, step: RunStep, seq: number): Json {
  const identity = { id: run.id, user: run.user, type: run.type };
  const numbered = seam >= 2 ? { step: seq } : {};
  if ("start" in step) return { seam, run: identity, ...numbered, start: { text: step.start.text } };
  const r = step.resume;
  return { seam, run: identity, ...numbered, resume: { invocation_id: r.invocationId, call_id: r.callId, name: r.name, response: r.response } };
}

// What /v1/run answered: the step's reply (seam 1, or a step refused at
// once), or that the image took the step and will reply later (seam 2).
export type RunSent = { accepted: number } | { reply: RunReply };

export function decodeRunSent(seam: SeamVersion, body: unknown): RunSent {
  if (!stepRepliesLater(seam) || !isObject(body) || body.outcome !== "accepted") return { reply: decodeRunReply(seam, body) };
  said(body, seam, "run accepted");
  need(typeof body.step === "number" && Number.isInteger(body.step) && body.step >= 1, "run accepted: no step number");
  return { accepted: body.step };
}

const FAILURE_KINDS: readonly FailureKind[] = ["bad_request", "model_refused", "busy", "agent_error"];

export function decodeRunReply(seam: SeamVersion, body: unknown): RunReply {
  need(isObject(body), "run reply: not an object");
  const base = said(body, seam, "run reply");
  if (body.outcome === "finished") {
    need(body.text === null || body.text === undefined || isString(body.text), "run reply: text is not a string");
    return { ...base, outcome: "finished", ...(isString(body.text) ? { text: body.text } : {}) };
  }
  if (body.outcome === "waiting") {
    const w = body.waiting;
    need(isObject(w) && isString(w.invocation_id) && isString(w.call_id) && isString(w.name) && isObject(w.args), "run reply: waiting names no call");
    return { ...base, outcome: "waiting", waiting: { invocationId: w.invocation_id, callId: w.call_id, name: w.name, args: w.args } };
  }
  if (body.outcome === "failed") {
    const e = body.error;
    need(isObject(e) && FAILURE_KINDS.includes(e.kind as FailureKind) && isString(e.message), "run reply: failed says not why");
    return { ...base, outcome: "failed", error: { kind: e.kind as FailureKind, message: e.message } };
  }
  throw new SeamMismatch(`run reply: no such outcome ${String(body.outcome)}`);
}

export const encodeCheckRequest = (seam: SeamVersion): Json => ({ seam });

function reachedMap(v: unknown, what: string): Record<string, Reached> {
  need(isObject(v), `check reply: no ${what}`);
  const out: Record<string, Reached> = {};
  for (const [host, r] of Object.entries(v)) {
    need(isObject(r), `check reply: ${host} says nothing`);
    out[host] = { ...(typeof r.status === "number" ? { status: r.status } : {}), ...(isString(r.error) ? { error: r.error } : {}) };
  }
  return out;
}

export function decodeCheckReply(seam: SeamVersion, body: unknown): CheckReply {
  need(isObject(body), "check reply: not an object");
  return { ...said(body, seam, "check reply"), names: reachedMap(body.names, "names"), internet: reachedMap(body.internet, "internet") };
}
