// Admin · Usage check: M3 step 12 on the deployed Worker (T118). Start runs
// one `usage_check` run for the signed-in user, on the current agent image
// (start-run.ts): in the run's container the agent makes one model call of
// each kind the step names, through models.cos and M2's pipeline, on the
// model the user chose for the task picked here
// (agent/cos_agent/agents/usage_check.py): a streamed call through ADK's own
// connector, an unstreamed and a streamed call with no caching, a 5-minute
// and a 1-hour cache write each followed by its read, and a streamed call the
// agent cuts before its last chunk. It ends with each reply's usage as the
// agent read it, cost included.
//
// The run's page then shows, for every call, three readings side by side:
// the reply's own usage (the agent's), the app's ledger row, and OpenRouter's
// record of the call once the check has read it (src/proxy/checks.ts, about a
// minute after each call), each with its verdict. The credit drawn against
// the app's count is on Models › Usage.
//
// Every call is the user's own, on their own OpenRouter key and credits,
// under their monthly budget. Nothing is started by opening the page: only
// Start does. Start only records the run (start-run.ts): its step goes on
// in the run's container, and the run's page shows how far it got. Owner only: behind the Cloudflare Access check (src/access.ts)
// that every request passes first.
//
//   GET  /chief-of-staff/admin/checks/usage            the form
//   POST /chief-of-staff/admin/checks/usage            start a run (task)
//   GET  /chief-of-staff/admin/checks/usage?run=<id>   one run's calls

import { routeTask, TASKS, taskById } from "../models/tasks";
import type { Run } from "../objects/run";
import { runObjectName } from "../objects/run";
import { blockedNoticeHtml } from "../objects/reply-control";
import type { Chief } from "../objects/chief";
import { TASK_MODELS_PATH, USAGE_CHECK_PATH, USAGE_PATH } from "../paths";
import { CONTROLS_CSS, esc, PAGE_CSS } from "../prices/page";
import { COST_ROUNDING_USD, readRunCalls, type RunCall } from "../proxy/checks";
import type { PluginRegistry } from "../proxy/plugin";
import { differencesText, exactUsd } from "../models/usage-checks";
import { MODELS_BLOCKED, refusedByModelsCos } from "./cos";
import { NoImageReleased, startAgentRun } from "./start-run";

export const USAGE_CHECK_RUN = "usage_check";
// The agent's app name for its sessions (agent/cos_agent/runs.py APP_NAME).
const APP_NAME = "chief_of_staff";
const RUN_ID = /^[0-9a-f-]{36}$/;

// One call as the agent reported it.
export interface ReplyCall {
  kind: string;
  streamed: boolean;
  status?: number;
  id?: string | null;
  // The reply's `usage`, verbatim (or ADK's reading of it, `read_by` adk);
  // null when the reply carried none.
  usage?: Record<string, unknown> | null;
  read_by?: string;
  error?: string;
  // The error's `type` as models.cos answered it: its own refusal's
  // (refusedByModelsCos), or none for OpenRouter's own error.
  error_type?: string;
}

export interface CheckReport {
  task: string;
  calls: ReplyCall[];
}

export function parseReport(text: string | undefined): CheckReport | undefined {
  if (!text) return undefined;
  try {
    const r = JSON.parse(text) as CheckReport;
    return typeof r.task === "string" && Array.isArray(r.calls) ? r : undefined;
  } catch {
    return undefined;
  }
}

// What the check's calls are for, in the order the agent makes them.
export const CALL_KINDS: Record<string, string> = {
  connector_stream: "Streamed, through ADK's connector",
  plain: "Unstreamed, no caching",
  streamed: "Streamed, no caching",
  cache_5m_write: "5-minute cache: write",
  cache_5m_read: "5-minute cache: read",
  cache_1h_write: "1-hour cache: write",
  cache_1h_read: "1-hour cache: read",
  cut: "Streamed, cut before its last chunk",
};

// The figures a reply's usage gives, in the ledger's terms.
interface ReplyFigures {
  prompt: number;
  cached: number;
  written: number;
  output: number;
  reasoning: number;
  costUsd?: number;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function replyFigures(usage: Record<string, unknown>): ReplyFigures {
  const prompt = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const completion = (usage.completion_tokens_details ?? {}) as Record<string, unknown>;
  const cost = typeof usage.cost === "number" ? usage.cost : undefined;
  const upstream = usage.is_byok === true ? num((usage.cost_details as Record<string, unknown> | undefined)?.upstream_inference_cost) : 0;
  return {
    prompt: num(usage.prompt_tokens),
    cached: num(prompt.cached_tokens),
    written: num(prompt.cache_write_tokens),
    output: num(usage.completion_tokens),
    reasoning: num(completion.reasoning_tokens),
    ...(cost !== undefined ? { costUsd: cost + upstream } : {}),
  };
}

export type Verdict = { ok: boolean; text: string };

// The app's row against the reply's own usage: every figure the reply gave
// (ADK's reading gives no cost), or, for a reply with no usage, that the row
// is never $0 and names where its figures came from.
export function replyVerdict(reply: ReplyCall | undefined, row: RunCall | undefined): Verdict {
  if (!row) {
    if (refusedByModelsCos(reply?.error_type)) return { ok: true, text: "Refused before OpenRouter: no row, as for every refusal the proxy makes itself." };
    // Every saved model left out of the user's allowed list: no call was made.
    if (reply?.error_type === MODELS_BLOCKED) return { ok: true, text: "Blocked by your OpenRouter settings before any call: no row." };
    return { ok: false, text: "The app wrote no row for this call." };
  }
  if (!reply) return { ok: false, text: "The agent reported no such call." };
  if (!reply.usage && row.status >= 400 && row.usageSource === "reply" && row.row.costUsd === 0) {
    return { ok: true, text: `Refused by OpenRouter (status ${row.status}) before it began: the row holds $0 and no generation ID.` };
  }
  if (!reply.usage) {
    const estimate = row.outputUnbounded ? "an estimate at list price, its output not bounded, until OpenRouter's record replaces it" : "an upper bound at list price, until OpenRouter's record replaces it";
    const from = row.usageSource === "generation" ? "OpenRouter's record of the call" : row.usageSource === "none" ? estimate : "the reply";
    return row.row.costUsd > 0 ? { ok: true, text: `No usage in the reply. The row holds ${exactUsd(row.row.costUsd)}, from ${from}.` } : { ok: false, text: `No usage in the reply, and the row holds $0, from ${from}.` };
  }
  const f = replyFigures(reply.usage);
  const r = row.row;
  const pairs: Array<[string, number, number]> = [
    ["input tokens", f.prompt, r.inputTokens + r.cachedInputTokens + r.cacheWriteTokens + r.cacheWrite1hTokens],
    ["cached input", f.cached, r.cachedInputTokens],
    ["cache writes", f.written, r.cacheWriteTokens + r.cacheWrite1hTokens],
    ["output tokens", f.output, r.outputTokens],
    ["reasoning tokens", f.reasoning, r.reasoningTokens],
  ];
  const off = pairs.filter(([, a, b]) => a !== b).map(([name, a, b]) => `${name} ${a.toLocaleString("en-US")} in the reply, ${b.toLocaleString("en-US")} in the row`);
  if (f.costUsd !== undefined && Math.abs(f.costUsd - r.costUsd) > COST_ROUNDING_USD) off.push(`cost ${exactUsd(f.costUsd)} in the reply, ${exactUsd(r.costUsd)} in the row`);
  const what = f.costUsd !== undefined ? "Every token count and the cost match the reply." : "Every token count matches the reply (ADK passes on no cost).";
  return off.length ? { ok: false, text: `Differs: ${off.join("; ")}.` } : { ok: true, text: what };
}

// The row against OpenRouter's record of the call.
export function recordVerdict(row: RunCall | undefined): Verdict | undefined {
  const check = row?.check;
  if (!check) return row?.callId ? { ok: false, text: "No check was written for this call." } : undefined;
  switch (check.state) {
    case "pending":
      return { ok: true, text: `Not read yet (${check.attempts} ${check.attempts === 1 ? "try" : "tries"} so far): reload in a minute.` };
    case "agrees":
      return { ok: true, text: "Agrees with the row." };
    case "filled":
      return { ok: true, text: "The reply had no usage: the row now holds this record's figures." };
    case "differs":
      return { ok: false, text: `Differs: ${differencesText(check.differences ?? {}, "in the row")}.` };
    case "corrected":
      return { ok: false, text: `OpenRouter billed more: the row now holds its cost. ${differencesText(check.differences ?? {}, "as first recorded")}.` };
    case "missing":
      return { ok: false, text: "OpenRouter had no record of the call by the last try." };
    case "failed":
      return { ok: false, text: `The app could not ask OpenRouter${check.lastError ? `: ${check.lastError}` : ""}.` };
  }
}

export interface PairedCall {
  kind: string;
  reply?: ReplyCall;
  row?: RunCall;
}

// Each reported call with its ledger row: by OpenRouter's generation ID where
// the agent saw one, else the next row not yet paired, in order (calls run
// one at a time). A call models.cos refused itself has no row; one
// OpenRouter refused has its row, with no generation ID, in order.
export function pairCalls(report: CheckReport | undefined, rows: RunCall[]): PairedCall[] {
  const free = [...rows];
  const take = (pred: (r: RunCall) => boolean): RunCall | undefined => {
    const i = free.findIndex(pred);
    return i < 0 ? undefined : free.splice(i, 1)[0];
  };
  const calls = report?.calls ?? [];
  const byId = calls.map((c) => (c.id ? take((r) => r.callId === c.id) : undefined));
  const paired = calls.map((c, i) => ({ kind: c.kind, reply: c, row: byId[i] ?? (refusedByModelsCos(c.error_type) ? undefined : take(() => true)) }));
  return [...paired, ...free.map((row) => ({ kind: "other", row }))];
}

const count = (n: number) => n.toLocaleString("en-US");

function usageText(f: ReplyFigures): string {
  return `in ${count(f.prompt)} (cached ${count(f.cached)}, written ${count(f.written)}) · out ${count(f.output)} (reasoning ${count(f.reasoning)})${f.costUsd !== undefined ? ` · ${exactUsd(f.costUsd)}` : ""}`;
}

function rowText(row: RunCall): string {
  const r = row.row;
  const writes = r.cacheWriteTokens ? `5-minute writes ${count(r.cacheWriteTokens)}` : r.cacheWrite1hTokens ? `1-hour writes ${count(r.cacheWrite1hTokens)}` : "written 0";
  const source = row.usageSource === "none" ? `estimate: the reply gave no usage${row.outputUnbounded ? ", not bounded" : ""}` : row.usageSource === "generation" ? "from OpenRouter's record" : "from the reply";
  return `in ${count(r.inputTokens + r.cachedInputTokens + r.cacheWriteTokens + r.cacheWrite1hTokens)} (cached ${count(r.cachedInputTokens)}, ${writes}) · out ${count(r.outputTokens)} (reasoning ${count(r.reasoningTokens)}) · ${exactUsd(r.costUsd)} · ${source}${row.status >= 300 ? ` · status ${row.status}` : ""}`;
}

function recordText(row: RunCall | undefined): string {
  const rec = row?.check?.record;
  if (!rec) return "";
  const flags = [rec.streamed ? "streamed" : rec.streamed === false ? "not streamed" : "", rec.cancelled ? "cancelled" : ""].filter(Boolean).join(", ");
  return `in ${count(rec.promptTokens)} (cached ${count(rec.cachedTokens)}) · out ${count(rec.completionTokens)} (reasoning ${count(rec.reasoningTokens)}) · ${exactUsd(rec.costUsd)}${flags ? ` · ${flags}` : ""}`;
}

const mark = (v: Verdict | undefined) => (v ? `<span class="pill${v.ok ? " ok" : ""}">${v.ok ? "OK" : "Look"}</span> ${esc(v.text)}` : "");

export function renderCallsTable(calls: PairedCall[]): string {
  const rows = calls
    .map((c) => {
      const reply = c.reply;
      const replyCell = reply?.error
        ? `<span class="warn-text">${esc(`${reply.status ? `status ${reply.status}: ` : ""}${reply.error}`)}</span>`
        : reply?.usage
          ? esc(usageText(replyFigures(reply.usage)))
          : reply
            ? `<span class="muted">no usage in the reply</span>`
            : "";
      return `<tr>
<th scope="row">${esc(CALL_KINDS[c.kind] ?? c.kind)}${c.row?.callId ? `<span class="u-sub mono">${esc(c.row.callId)}</span>` : reply?.id ? `<span class="u-sub mono">${esc(reply.id)}</span>` : ""}</th>
<td>${replyCell}</td>
<td>${c.row ? esc(rowText(c.row)) : `<span class="muted">no row</span>`}<span class="u-sub">${mark(replyVerdict(reply, c.row))}</span></td>
<td>${esc(recordText(c.row))}<span class="u-sub">${mark(recordVerdict(c.row))}</span></td>
</tr>`;
    })
    .join("\n");
  return `<div class="tbl-wrap"><table class="calls">
<thead><tr><th scope="col">Call</th><th scope="col">The reply's own usage</th><th scope="col">The app's row</th><th scope="col">OpenRouter's record</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

const page = (body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin · Usage check · Chief of staff</title>
<style>${PAGE_CSS}${CONTROLS_CSS}
form { margin: 12px 0; display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
form select { min-height: 36px; max-width: 100%; }
ol.plan { padding-left: 20px; }
table.calls { table-layout: auto; }
table.calls th, table.calls td { vertical-align: top; padding: 8px 6px; font-size: .88rem; }
table.calls tbody th { font-weight: 600; min-width: 9rem; }
.u-sub { display: block; font-size: .8rem; color: var(--muted); font-weight: 400; overflow-wrap: anywhere; margin-top: 2px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .74rem; }
.pill.ok { background: var(--ok-soft); color: var(--ok); }
.warn-text { color: var(--warn); }
</style>
</head>
<body>
<main class="screen">
<h1>Admin</h1>
<h2>Usage check</h2>
${body}
</main>
</body>
</html>`;

const html = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const PLAN = `<ol class="plan small">
${Object.values(CALL_KINDS).map((k) => `<li>${esc(k)}</li>`).join("\n")}
</ol>
<p class="small muted">Each cache write sends about 6,000 tokens of made-up text marked for that cache (OpenRouter's top-level <code>cache_control</code>), and its read sends the same again. The other calls are a few dozen tokens each, their replies capped at 16 tokens; the cut call's at 1,200, though it is closed after its first piece of text.</p>`;

// Each task with the model its calls go to now (the user's choice, still
// offered), the first such task picked; a task with none cannot be picked.
async function startForm(env: UsageCheckEnv, userId: string): Promise<string> {
  const plugins = await env.plugins();
  const routes = await Promise.all(TASKS.map(async (t) => ({ task: t, route: await routeTask(env.DB, plugins, userId, t.id) })));
  const first = routes.find((r) => r.route)?.task.id;
  if (!first) return `<div class="banner warn" role="status">No task has a model to call yet. Choose one on <a href="${TASK_MODELS_PATH}">Model for each task</a> first.</div>`;
  const options = routes.map(
    ({ task, route }) =>
      `<option value="${esc(task.id)}"${task.id === first ? " selected" : ""}${route ? "" : " disabled"}>${esc(task.label)}: ${route ? esc(route.main.model) : "no model chosen"}</option>`,
  );
  return `<form method="post"><label for="task">Task</label><select id="task" name="task">${options.join("")}</select><button type="submit" class="btn">Start the check</button></form>`;
}

export interface UsageCheckEnv {
  DB: D1Database;
  CHIEF: DurableObjectNamespace<Chief>;
  RUN: DurableObjectNamespace<Run>;
  plugins: () => Promise<PluginRegistry>;
}

// The run's report: its agent's last words, from the run's session.
async function readRunReport(env: UsageCheckEnv, userId: string, runId: string): Promise<CheckReport | undefined> {
  const stub = env.RUN.getByName(runObjectName(userId, runId));
  const url = `http://sessions.cos/apps/${APP_NAME}/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(runId)}`;
  const response = await stub.sessions(new Request(url));
  if (!response.ok) return undefined;
  const session = (await response.json()) as { events?: Array<{ author?: string; content?: { parts?: Array<{ text?: string }> } }> };
  const last = [...(session.events ?? [])].reverse().find((e) => e.author === USAGE_CHECK_RUN);
  return parseReport(last?.content?.parts?.map((p) => p.text ?? "").join(""));
}

async function runPage(env: UsageCheckEnv, userId: string, runId: string): Promise<string> {
  const stub = env.RUN.getByName(runObjectName(userId, runId));
  const record = await stub.record();
  if (!record || record.userId !== userId || record.type !== USAGE_CHECK_RUN) return `<div class="banner warn" role="alert">No usage check run of yours with that id.</div>`;
  const [report, rows, steps] = await Promise.all([readRunReport(env, userId, runId), readRunCalls(env.DB, userId, runId), stub.steps()]);
  const failed = steps.find((s) => s.outcome === "failed");
  const notice = failed ? `<div class="banner warn" role="alert">${blockedNoticeHtml(failed.detail) ?? `The run failed: ${esc(failed.detail ?? "no reason given")}`}</div>` : "";
  const task = report ? taskById(report.task) : undefined;
  const head = `<p>Run <code>${esc(runId)}</code>, started ${esc(record.createdAt.slice(0, 16).replace("T", " "))} UTC on image <code>${esc(record.imageTag)}</code>: ${esc(record.state)}${task ? `, on ${esc(task.label)}` : ""}.</p>`;
  const note = `<p class="small muted">The run's step goes on in its container after Start, and its calls show here as it makes them. OpenRouter's record of each call is read about a minute after the call, then retried for some hours: reload to see it. The credit OpenRouter drew, against the app's count, is on <a href="${USAGE_PATH}">Models › Usage</a>.</p>`;
  return `${notice}${head}${renderCallsTable(pairCalls(report, rows))}${note}<p><a href="${USAGE_CHECK_PATH}">Start another</a></p>`;
}

export async function handleUsageCheck(request: Request, env: UsageCheckEnv, userId: string): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET") {
    const runId = url.searchParams.get("run");
    if (runId === null) {
      return html(
        page(
          `<p>Makes one model call of each kind below from inside an agent run's container, through the app's pipeline, on the model you chose for the task you pick, then shows for every call the reply's own usage, the app's row and OpenRouter's record of the call. The calls are yours: on your OpenRouter key and credits, under your monthly budget.</p>${PLAN}${await startForm(env, userId)}`,
        ),
      );
    }
    if (!RUN_ID.test(runId)) return html(page(`<div class="banner warn" role="alert">Not a run id.</div>`), 400);
    return html(page(await runPage(env, userId, runId)));
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
  const task = (await request.formData()).get("task");
  if (typeof task !== "string" || !taskById(task)) return html(page(`<div class="banner warn" role="alert">Pick one of the app's tasks.</div>${await startForm(env, userId)}`), 400);
  let runId: string;
  try {
    runId = (await startAgentRun(env, { userId, type: USAGE_CHECK_RUN, text: task })).runId;
  } catch (error) {
    const why = error instanceof NoImageReleased || error instanceof Error ? error.message : String(error);
    return html(page(`<div class="banner warn" role="alert">The run did not start: ${esc(why)}</div>${await startForm(env, userId)}`), 502);
  }
  return new Response(null, { status: 303, headers: { location: `${url.origin}${USAGE_CHECK_PATH}?run=${encodeURIComponent(runId)}` } });
}

export const isUsageCheckPath = (pathname: string): boolean => pathname === USAGE_CHECK_PATH;
