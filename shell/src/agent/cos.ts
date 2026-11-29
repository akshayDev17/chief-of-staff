// The five names' entrypoints (names.ts): what a run's container reaches,
// each answering only for the run in its props.
//
//   answerModels(request, props, deps) -> Response     models.cos
//   answerSessions(request, props, run) -> Response    sessions.cos
//   answerFiles(request, props, files) -> Response     files.cos
//   answerNotYet(name, request, props) -> Response     hub.cos, vault.cos
//
// Every name answers GET /v1/ping with itself and its run (the image's
// /v1/check). A run with no user (an image check) gets nothing else.
//
// models.cos: every model call the agent makes, through M2's pipeline
// (design-v3 1.4; src/proxy/README.md). The container sends OpenAI's chat-
// completions format, the format OpenRouter takes, to
// POST /v1/chat/completions, naming the task in `model` (agent/cos_agent/
// models.py). The shell routes it with `callTask` to the model the run's user
// chose for that task: OpenRouter only, with the user's own key from their
// vault, the monthly budget stop, the task's one fallback and a ledger row
// per call carrying the run. The reply is OpenRouter's own, untouched. The
// container never names a model, holds no key, and cannot steer routing:
// `model`, `models`, `route`, `provider` and `plugins` are the shell's.
// A streamed call (`stream: true`, as ADK's connector sends it when the run
// streams) comes back as OpenRouter's event stream, byte for byte, once it
// carries its first output (one that fails or ends before any goes to the
// task's fallback, so the container sees only the fallback's reply), while the
// proxy reads its usage from the stream's last chunk; its ledger row is
// written as the stream begins, at the call's upper bound, and updated in
// place when the stream ends, or when the container closes it, which also
// stops the call at OpenRouter (src/proxy/README.md, T118). A refusal
// models.cos makes itself (refusedByModelsCos) writes no row; a refusal
// from OpenRouter writes one and passes OpenRouter's own error through,
// except where it refused every model the task has saved for the user's
// settings there. That reply, and the refusal for a task whose every saved
// model those settings leave out (no call made), is models.cos's own
// `models_blocked` (403),
// saying "Both models for <task> are blocked by your OpenRouter settings",
// which the step fails with at once (src/objects/run.ts).
//
// sessions.cos: the run's ADK session, and its waiting records and effect
// keys, kept and served by its own `Run` object (`Run.sessions`;
// src/objects/sessions.ts and src/objects/waits.ts, whose headers are the
// contract), reached by the object id in the props, so the container's
// requests reach that run's object and no other; the object answers only for
// its run's own user.
//
// files.cos: the run's browser state (T22), one opaque blob per run, kept in
// R2 under the run's user's own prefix and sealed with that user's own key
// (src/files.ts), at users/<user>/browser-state/<run>. A browser run's
// container saves it before it stops to wait and restores it first on every
// cold resume (src/agent/container.ts), and the run deletes it whenever it
// ends (src/objects/run.ts finish):
//   PUT /v1/browser-state  <bytes>  -> 200 {saved: <bytes>} | 400
//   GET /v1/browser-state           -> 200 <bytes> | 404
// The bucket is the optional binding FILES: until one is bound (the
// Cloudflare account has none yet), and without the vault key, files.cos
// refuses with 503 and says which is missing.

import { WorkerEntrypoint } from "cloudflare:workers";
import { callTask, taskById, type TaskOutcome } from "../models/tasks";
import { TASK_MODELS_PATH } from "../paths";
import type { PluginRegistry } from "../proxy/plugin";
import type { CallOutcome, Refusal } from "../proxy/proxy";
import { browserStateKey, getUserFile, putUserFile, type FileStore } from "../files";
import { readProviderPlugins, type ProvidersEnv } from "../providers/index";
import { importVaultKey } from "../vault";
import type { Run } from "../objects/run";
import type { CosName, CosProps } from "./names";

// What sessions.cos needs of a `Run` object (src/objects/run.ts).
export type RunSessions = Pick<Run, "sessions">;

export interface CosEnv extends ProvidersEnv {
  DB: D1Database;
  // The `Run` objects, one per run (src/objects/run.ts).
  RUN: DurableObjectNamespace<Run>;
  // The users' files (src/files.ts): not bound until the account has a bucket.
  FILES?: R2Bucket;
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
// OpenAI's error shape, which the image's LiteLLM connector reads.
const refuse = (status: number, type: string, message: string): Response => json({ error: { message, type, code: status } }, status);

const ping = (name: CosName, props: CosProps): Response => json({ name, run: props.run });

const isPing = (request: Request): boolean => request.method === "GET" && new URL(request.url).pathname === "/v1/ping";

async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const STEERING = ["model", "models", "route", "provider", "plugins"];

// Each refusal of the proxy, as the HTTP status the connector reads.
const REFUSAL_STATUS: Record<Refusal, number> = {
  no_budget: 402,
  budget_spent: 402,
  not_connected: 401,
  credential_failed: 401,
  not_callable: 409,
  no_price: 409,
  no_cap: 409,
  no_plugin: 409,
};

// The refusals models.cos makes itself, by their error `type`: each comes
// before any call reaches a provider, so none writes a ledger row.
const REQUEST_REFUSALS: readonly string[] = ["not_found", "no_user", "bad_request", "no_such_task", "no_model"];
// models_blocked is not among them: it has rows when the provider refused
// the saved models, and none when the allowed list left them all out.
export const refusedByModelsCos = (type: string | undefined): boolean =>
  type !== undefined && (Object.hasOwn(REFUSAL_STATUS, type) || REQUEST_REFUSALS.includes(type));

// Every model a task has saved is blocked by the user's settings at the
// provider: the provider refused them, or the user's allowed list leaves
// them out (models/tasks.ts callTask). The step stops at once with the
// reason (the owner, 2026-11-29). OpenRouter's
// own errors stay in the ledger rows; the image never retries a call.
export const MODELS_BLOCKED = "models_blocked";

export function modelsReply(outcome: TaskOutcome): Response {
  if (outcome.blocked) {
    return refuse(403, MODELS_BLOCKED, `${MODELS_BLOCKED}: ${outcome.blocked}. Choose another model for it on Models › Setup › Model for each task (${TASK_MODELS_PATH}).`);
  }
  switch (outcome.kind) {
    case "answered":
      return json(outcome.body, outcome.status);
    case "streaming":
      return new Response(outcome.stream, { status: outcome.status, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    case "provider_error":
      return json(outcome.body ?? { error: { message: "the provider did not reply", type: "no_reply", code: 502 } }, outcome.status || 502);
    case "refused":
      return refuse(REFUSAL_STATUS[outcome.reason] ?? 409, outcome.reason, `${outcome.reason}: ${outcome.detail}`);
    case "no_model":
      return refuse(409, "no_model", `no_model: ${outcome.detail}`);
  }
}

export interface ModelsDeps {
  db: D1Database;
  plugins: () => Promise<PluginRegistry>;
  now?: () => Date;
  // Keeps the Worker alive for work after the reply (a streamed call's
  // ledger row, updated once its stream ends): the entrypoint's ctx.waitUntil.
  waitUntil: (work: Promise<unknown>) => void;
}

export async function answerModels(request: Request, props: CosProps, deps: ModelsDeps): Promise<Response> {
  if (isPing(request)) return ping("models.cos", props);
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || path !== "/v1/chat/completions") return refuse(404, "not_found", `models.cos has no ${request.method} ${path}`);
  if (!props.user) return refuse(403, "no_user", "this run belongs to no user, so it makes no model calls");
  const body = await readJson(request);
  if (!body || !Array.isArray(body.messages)) return refuse(400, "bad_request", "a chat-completions request with messages");
  const task = typeof body.model === "string" ? taskById(body.model) : undefined;
  if (!task) return refuse(400, "no_such_task", `model names the call's task, one of the app's tasks; got ${JSON.stringify(body.model)}`);
  const request_ = Object.fromEntries(Object.entries(body).filter(([k]) => !STEERING.includes(k)));
  const outcome = await callTask(deps.db, await deps.plugins(), { userId: props.user, task: task.id, runId: props.run, request: () => request_ }, deps.now);
  if (outcome.kind === "streaming") {
    deps.waitUntil(outcome.ledgered.catch((e: unknown) => console.error(`models.cos: a streamed call's ledger row was not updated from its end, so it stays at its bound: ${e instanceof Error ? e.message : String(e)}`)));
  }
  return modelsReply(outcome);
}

export async function answerSessions(request: Request, props: CosProps, run: RunSessions): Promise<Response> {
  if (isPing(request)) return ping("sessions.cos", props);
  if (!props.user) return refuse(403, "no_user", "this run belongs to no user, so it keeps no session");
  return run.sessions(request);
}

const BROWSER_STATE = "/v1/browser-state";
export const MAX_BROWSER_STATE_BYTES = 10 * 1024 * 1024;

// The file store files.cos keeps the run's files in, or why it has none.
export async function readFileStore(env: Pick<CosEnv, "DB" | "FILES" | "VAULT_KEY">): Promise<FileStore | string> {
  if (!env.FILES) return "no R2 bucket is bound as FILES, so files.cos keeps no files yet";
  if (!env.VAULT_KEY?.trim()) return "the vault key VAULT_KEY is not set, so files.cos cannot seal a file";
  return { bucket: env.FILES, db: env.DB, vaultKey: await importVaultKey(env.VAULT_KEY) };
}

export async function answerFiles(request: Request, props: CosProps, files: () => Promise<FileStore | string>, now: Date = new Date()): Promise<Response> {
  if (isPing(request)) return ping("files.cos", props);
  const path = new URL(request.url).pathname;
  if (path !== BROWSER_STATE) return refuse(404, "not_found", `files.cos has no ${request.method} ${path}`);
  if (!props.user) return refuse(403, "no_user", "this run belongs to no user, so it keeps no files");
  const store = await files();
  if (typeof store === "string") return refuse(503, "no_file_store", store);
  const key = browserStateKey(props.user, props.run);
  if (request.method === "PUT") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > MAX_BROWSER_STATE_BYTES) return refuse(400, "bad_request", `a browser state is 1 to ${MAX_BROWSER_STATE_BYTES} bytes`);
    await putUserFile(store, props.user, key, bytes, now);
    return json({ saved: bytes.byteLength });
  }
  if (request.method === "GET") {
    const bytes = await getUserFile(store, props.user, key);
    if (!bytes) return refuse(404, "no_browser_state", "this run has saved no browser state");
    return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
  }
  return refuse(405, "method_not_allowed", "use GET or PUT");
}

// The names no run uses yet: each answers its ping, and says what it is for.
const NOT_YET: Record<"hub.cos" | "vault.cos", string> = {
  "hub.cos": "the user's knowledge hub",
  "vault.cos": "a credential, at the moment it is typed",
};

export function answerNotYet(name: keyof typeof NOT_YET, request: Request, props: CosProps): Response {
  if (isPing(request)) return ping(name, props);
  return refuse(501, "not_served_yet", `${name} (${NOT_YET[name]}) serves nothing yet`);
}

export class ModelsCos extends WorkerEntrypoint<CosEnv, CosProps> {
  override fetch(request: Request): Promise<Response> {
    return answerModels(request, this.ctx.props, {
      db: this.env.DB,
      plugins: () => readProviderPlugins(this.env, this.env.DB),
      waitUntil: (work) => this.ctx.waitUntil(work),
    });
  }
}

export class SessionsCos extends WorkerEntrypoint<CosEnv, CosProps> {
  override fetch(request: Request): Promise<Response> {
    const { RUN } = this.env;
    return answerSessions(request, this.ctx.props, RUN.get(RUN.idFromString(this.ctx.props.object)));
  }
}

export class HubCos extends WorkerEntrypoint<CosEnv, CosProps> {
  override fetch(request: Request): Response {
    return answerNotYet("hub.cos", request, this.ctx.props);
  }
}

export class VaultCos extends WorkerEntrypoint<CosEnv, CosProps> {
  override fetch(request: Request): Response {
    return answerNotYet("vault.cos", request, this.ctx.props);
  }
}

export class FilesCos extends WorkerEntrypoint<CosEnv, CosProps> {
  override fetch(request: Request): Promise<Response> {
    return answerFiles(request, this.ctx.props, () => readFileStore(this.env));
  }
}
