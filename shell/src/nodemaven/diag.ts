// THROWAWAY DIAGNOSTIC (AKS-182): never a PR, never merged. The sandbox's
// Admin · NodeMaven card was refused GET /api-keys with the app's sub-key
// ("You do not have permission to perform this action."), so this one
// read-only page shows what NodeMaven answers that key on each call below:
// the HTTP status and NodeMaven's own error code and message. It never shows
// a response body (the sub-users list carries proxy passwords) or any key.
// The GET creates, changes and deletes nothing at NodeMaven; only the write
// probe's POST (below) does, and it deletes what it made at once.
//
//   GET /sandbox/chief-of-staff/admin/nodemaven/diag   owner only, sandbox only
//
// It also reads a single sub-user (GET /sub-users/?id=) and, for the app's own
// sub-user, today's data (GET /statistics/data/), the rest of T28's reads.
// The GET never calls POST /sub-users/ or POST /proxy-checks/location; both
// are listed in its table as skipped, and only the write probe below runs them.
//
//   POST /sandbox/chief-of-staff/admin/nodemaven/diag   the sub-user write probe (the owner's go, 2026-12-01)
//
// Each button posts here with its `action` (a POST, so no reload or prefetch
// repeats it; a form from another site is refused): `probe` (below),
// `create-test` (one test sub-user, its login shown once on that no-store page,
// never logged or kept), `delete-test` (that sub-user by its id, checked to be
// a probe sub-user first, then confirmed gone) and `delete-leftovers` (every
// sub-user named with the probe prefix, never one the app has on record).
// The `probe` button's run: It answers whether a sub-user the
// app makes can be used as a proxy (writeProbe below): create one throwaway
// sub-user, run NodeMaven's location check with its credentials, read it,
// delete it at once and confirm it is gone. The table shows each call, status
// and message, and the exit country, region and city, never the sub-user's
// name, id or password.

import { DEPLOYMENT_LABEL } from "../deployment-mark";
import { ADMIN_NODEMAVEN_PATH } from "../paths";
import { esc } from "../prices/page";
import { APP_KEY_NAME, NODEMAVEN_API, readRefusal, SUB_USER_PREFIX } from "./api";
import { ALNUM, GATEWAY_HOST, GATEWAY_HTTP_PORT, LOWER_ALNUM, newSessionId, randomText, sessionUsername } from "./session";
import { readLink, readSubUser, readSubUserIds, type Link, type OwnerVault } from "./store";

export const NODEMAVEN_DIAG_PATH = `${ADMIN_NODEMAVEN_PATH}/diag`;

// Only the sandbox: its pages are labelled "Sandbox" and its key is its own.
const isSandbox = (): boolean => DEPLOYMENT_LABEL === "Sandbox" && APP_KEY_NAME === "chief-of-staff-sandbox";

// Exactly the calls asked for, each a GET, none with a body.
const CALLS = [
  "/account/",
  "/account/balance/",
  `/locations/regions/?${new URLSearchParams({ country__code: "in", connection_type: "residential", limit: "1000", offset: "0" })}`,
  "/sub-users/",
  "/api-keys",
];

interface Row {
  call: string;
  status: string;
  code: string;
  message: string;
}

// One GET with the app's key. `label` is what the table shows, so a
// sub-user's id or name never appears; the body is returned only so a
// sub-user id can be taken from the list, and is never shown.
async function probe(appKey: string, path: string, fetcher: typeof fetch, label = path, method = "GET", send?: unknown, timeoutMs = 15_000): Promise<{ row: Row; body: unknown }> {
  const call = `${method} ${label}`;
  let response: Response;
  try {
    response = await fetcher(`${NODEMAVEN_API}${path}`, {
      method,
      headers: { authorization: `x-api-key ${appKey}`, accept: "application/json", ...(send === undefined ? {} : { "content-type": "application/json" }) },
      ...(send === undefined ? {} : { body: JSON.stringify(send) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { row: { call, status: "no answer", code: "", message: "NodeMaven did not answer" }, body: undefined };
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (response.ok) return { row: { call, status: String(response.status), code: "", message: "OK (body not shown)" }, body };
  const refusal = readRefusal(response.status, body);
  return { row: { call, status: String(response.status), code: refusal.code ?? "", message: refusal.message.slice(0, 300) }, body };
}

const skipped = (call: string, why: string): Row => ({ call, status: "skipped", code: "", message: why });

// The first sub-user id in GET /sub-users/'s SubUserManyResponse { payload: [{ id, is_default_user }] }, not the main account's.
function firstSubUserId(body: unknown): string | undefined {
  const payload = typeof body === "object" && body !== null ? (body as { payload?: unknown }).payload : undefined;
  if (!Array.isArray(payload)) return undefined;
  const row = payload.find((p) => typeof p === "object" && p !== null && typeof (p as { id?: unknown }).id === "string" && (p as { is_default_user?: unknown }).is_default_user !== true) as { id: string } | undefined;
  return row?.id;
}

// The base calls, then a single sub-user (the app's own when it has made one,
// else the first sub-user the list gives) and that sub-user's data today
// (T28's cost read, GET /statistics/data/), only for the app's own.
async function probeAll(db: D1Database, vault: OwnerVault, link: Link, fetcher: typeof fetch): Promise<Row[]> {
  const key = link.appKey.secret;
  const base = await Promise.all(CALLS.map((path) => probe(key, path, fetcher)));
  const rows = base.map((b) => b.row);
  const [firstUser] = await readSubUserIds(db);
  const own = firstUser ? await readSubUser(db, vault, link, firstUser) : undefined;
  const listed = firstSubUserId(base[CALLS.indexOf("/sub-users/")]?.body);
  const oneId = own?.id ?? listed;
  const oneLabel = `/sub-users/?id=<${own ? "the app's own sub-user" : "the first sub-user listed"}>`;
  rows.push(oneId ? (await probe(key, `/sub-users/?${new URLSearchParams({ id: oneId })}`, fetcher, oneLabel)).row : skipped("/sub-users/?id=<a sub-user>", "No sub-user id known: the app has made none and the list gave none"));
  if (own) {
    const query = new URLSearchParams({ proxy_username: own.username, timezone: "UTC", request_source: "proxy", period: "today" });
    rows.push((await probe(key, `/statistics/data/?${query}`, fetcher, "/statistics/data/?proxy_username=<the app's own sub-user>&period=today")).row);
  } else {
    rows.push(skipped("/statistics/data/?proxy_username=<the app's own sub-user>", "The app has made no sub-user yet"));
  }
  rows.push(skipped("POST /sub-users/", "Not called on this read: the write probe button below creates and deletes one throwaway sub-user"));
  rows.push(skipped("POST /proxy-checks/location", "Not called on this read: the write probe below runs it with its own throwaway sub-user"));
  return rows;
}

// NodeMaven's dashboard place to delete a sub-user by hand.
// Every sub-user this page makes is named PROBE_PREFIX and 20 random letters
// and digits. The app's own sub-users are SUB_USER_PREFIX and 24 lowercase
// letters and digits, never another underscore, so none starts with it.
const PROBE_PREFIX = `${SUB_USER_PREFIX}probe_`;
const newProbeCredentials = () => ({ proxy_username: `${PROBE_PREFIX}${randomText(LOWER_ALNUM, 20)}`, proxy_password: randomText(ALNUM, 40) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DELETE_BY_HAND = `Use "Delete every leftover probe sub-user" on the diagnostic page, or in NodeMaven's dashboard, Proxy Setup, Users, delete the sub-users whose name starts with ${PROBE_PREFIX}.`;

const field = (o: unknown, name: string): unknown => (typeof o === "object" && o !== null ? (o as Record<string, unknown>)[name] : undefined);
const shown = (v: unknown): string => (typeof v === "string" && v ? v : v === null || v === undefined ? "none" : String(v));

// Maharashtra's own NodeMaven code from PaginatedRegionList { results: [{ code, name }] }.
function maharashtraCode(body: unknown): string | undefined {
  const results = field(body, "results");
  const row = Array.isArray(results) ? results.find((r) => String(field(r, "name")).toLowerCase() === "maharashtra") : undefined;
  const code = field(row, "code");
  return typeof code === "string" && code ? code : undefined;
}

// The write probe: can a sub-user the app makes be used as a proxy? With the
// app's key: (1) POST /sub-users/ for one throwaway sub-user, traffic limited
// to 1 MB (1,000,000 bytes) so NodeMaven's own check can run and nothing more;
// refused, it stops there. (2) POST /proxy-checks/location with THAT
// sub-user's credentials, India, Maharashtra, a sticky session: NodeMaven's
// check that the proxy authenticates and where it exits. (3) GET it by id.
// (4) DELETE it by id, always once it exists, then GET it to confirm it is gone.
// Documented (docs.nodemaven.com/proxy-api/sub-users and /proxy-checks, read
// 2026-12-01): POST /sub-users/ { proxy_username, proxy_password (9 to 100 of
// [a-zA-Z0-9_]), is_traffic_limited, traffic_limit (bytes) } -> 200 { payload
// { id } }; POST /proxy-checks/location { credentials { username, password },
// config { proxy_type, protocol, session_mode, ttl_seconds, targeting {
// country, region } }, timeout_seconds } -> 200 { status (ok | failed),
// exit_ip, observed { country, region, city, zip, isp }, location_match,
// mismatched, error_code, error_message }, 403, 422; GET and DELETE
// /sub-users/?id=<uuid> (204; 404 when there is none). The sub-user's name and
// password are blanked out of every message shown.
async function writeProbe(link: Link, fetcher: typeof fetch): Promise<{ rows: Row[]; warning?: string; exit?: string }> {
  const key = link.appKey.secret;
  const credentials = newProbeCredentials();
  const hide = (r: Row): Row => ({ ...r, message: r.message.split(credentials.proxy_username).join("<it>").split(credentials.proxy_password).join("<it>") });
  const create = await probe(key, "/sub-users/", fetcher, "/sub-users/ (one throwaway sub-user, 1 MB limit)", "POST", { ...credentials, is_traffic_limited: true, traffic_limit: 1_000_000 });
  const rows = [hide(create.row)];
  if (!create.row.status.startsWith("2")) {
    return { rows, warning: "NodeMaven refused to create a sub-user with the app's key, so the probe stopped here. T28's design (each user's own sub-user, made with the app's key) depends on this call." };
  }
  const id = field(field(create.body, "payload"), "id");
  if (typeof id !== "string" || !id) return { rows, warning: `NodeMaven answered that it made the sub-user but gave no id, so it was NOT deleted. Next step: ${DELETE_BY_HAND}` };
  const byId = new URLSearchParams({ id });
  let exit: string | undefined;
  let removed: Row | undefined;
  try {
    const regions = await probe(key, `/locations/regions/?${new URLSearchParams({ country__code: "in", connection_type: "residential", limit: "1000", offset: "0" })}`, fetcher, "/locations/regions/ (India, for Maharashtra's code)");
    rows.push(regions.row);
    const listed = maharashtraCode(regions.body);
    const region = listed ?? "maharashtra";
    // Not a secret: shown so the region value sent can be checked against the list.
    regions.row.message += listed ? `; Maharashtra's code in the list: ${listed}` : "; Maharashtra not found in the list, sent the fallback maharashtra";
    const request = {
      credentials: { username: credentials.proxy_username, password: credentials.proxy_password },
      config: { proxy_type: "residential", protocol: "http", session_mode: "sticky", ttl_seconds: 600, targeting: { country: "in", region } },
      timeout_seconds: 20,
    };
    const check = await probe(key, "/proxy-checks/location", fetcher, `/proxy-checks/location (its credentials, country in, region ${region}, http, sticky, ttl 600, timeout 20)`, "POST", request, 45_000);
    if (!check.row.status.startsWith("2")) {
      // ValidationErrorResponse { error: { code, message, details: [{ field, issue }] } }: each field and its reason.
      const details = field(field(check.body, "error"), "details");
      const issues = Array.isArray(details) ? details.map((d) => `${shown(field(d, "field"))}: ${shown(field(d, "issue"))}`) : [];
      if (issues.length) check.row.message = `${check.row.message}. Details: ${issues.join("; ")}`.slice(0, 1000);
    } else {
      const b = check.body;
      const mismatched = field(b, "mismatched");
      const levels = Array.isArray(mismatched) ? mismatched.map((m) => shown(field(m, "level"))).join(", ") : "";
      check.row.message = `status ${shown(field(b, "status"))}, location_match ${shown(field(b, "location_match"))}${levels ? `, mismatched ${levels}` : ""}, error_code ${shown(field(b, "error_code"))}, error_message ${shown(field(b, "error_message"))}`;
      const observed = field(b, "observed");
      exit = `country ${shown(field(observed, "country"))}, region ${shown(field(observed, "region"))}, city ${shown(field(observed, "city"))}`;
    }
    rows.push(hide(check.row));
    rows.push(hide((await probe(key, `/sub-users/?${byId}`, fetcher, "/sub-users/?id=<it>")).row));
  } finally {
    removed = hide((await probe(key, `/sub-users/?${byId}`, fetcher, "/sub-users/?id=<it>", "DELETE")).row);
    rows.push(removed);
    rows.push(hide((await probe(key, `/sub-users/?${byId}`, fetcher, "/sub-users/?id=<it> (confirm it is gone)")).row));
  }
  if (!removed.status.startsWith("2")) return { rows, ...(exit ? { exit } : {}), warning: `The throwaway sub-user was NOT deleted (DELETE answered ${removed.status}). Next step: ${DELETE_BY_HAND}` };
  return { rows, ...(exit ? { exit } : {}) };
}

// A sub-user list as an array, whether NodeMaven's `payload` is one object or several.
const payloadList = (body: unknown): unknown[] => {
  const p = field(body, "payload");
  return Array.isArray(p) ? p : p ? [p] : [];
};

// "Create a test sub-user and show its login once": one sub-user under the
// probe prefix, 1 MB limit, its login answered on this one page only. The
// app keeps none of it.
async function createTestSubUser(link: Link, fetcher: typeof fetch): Promise<{ rows: Row[]; warning?: string; login?: { username: string; password: string; id: string } }> {
  const credentials = newProbeCredentials();
  const hide = (r: Row): Row => ({ ...r, message: r.message.split(credentials.proxy_username).join("<it>").split(credentials.proxy_password).join("<it>") });
  const create = await probe(link.appKey.secret, "/sub-users/", fetcher, "/sub-users/ (one test sub-user, 1 MB limit)", "POST", { ...credentials, is_traffic_limited: true, traffic_limit: 1_000_000 });
  const rows = [hide(create.row)];
  if (!create.row.status.startsWith("2")) return { rows, warning: "NodeMaven refused to create the test sub-user, so there is nothing to delete." };
  const id = field(payloadList(create.body)[0], "id");
  if (typeof id !== "string" || !UUID.test(id)) return { rows, warning: `NodeMaven answered that it made the sub-user but gave no id. Next step: ${DELETE_BY_HAND}` };
  return { rows, login: { username: credentials.proxy_username, password: credentials.proxy_password, id } };
}

// "Delete the test sub-user": deletes it by id only after reading it and
// finding a probe sub-user's name, then reads it again to confirm it is gone.
async function deleteTestSubUser(link: Link, fetcher: typeof fetch, id: string): Promise<{ rows: Row[]; warning?: string }> {
  if (!UUID.test(id)) return { rows: [], warning: `That isn't a sub-user id, so nothing was deleted. ${DELETE_BY_HAND}` };
  const key = link.appKey.secret;
  const byId = new URLSearchParams({ id });
  const read = await probe(key, `/sub-users/?${byId}`, fetcher, "/sub-users/?id=<it> (check it is a probe sub-user)");
  const rows = [read.row];
  if (read.row.status === "404") return { rows };
  if (!read.row.status.startsWith("2")) return { rows, warning: `It couldn't be read, so nothing was deleted. Try again, or: ${DELETE_BY_HAND}` };
  const name = field(payloadList(read.body)[0], "proxy_username");
  if (typeof name !== "string" || !name.startsWith(PROBE_PREFIX)) return { rows, warning: "That id isn't one of this page's probe sub-users, so nothing was deleted." };
  const removed = await probe(key, `/sub-users/?${byId}`, fetcher, "/sub-users/?id=<it>", "DELETE");
  rows.push(removed.row);
  const gone = await probe(key, `/sub-users/?${byId}`, fetcher, "/sub-users/?id=<it> (confirm it is gone)");
  rows.push(gone.row);
  if (!removed.row.status.startsWith("2") || gone.row.status !== "404") return { rows, warning: `The test sub-user is NOT confirmed deleted. Next step: ${DELETE_BY_HAND}` };
  return { rows };
}

// "Delete every leftover probe sub-user": lists the sub-users and deletes
// only those named with the probe prefix, never one the app has on record.
async function deleteLeftovers(db: D1Database, link: Link, fetcher: typeof fetch): Promise<{ rows: Row[]; deleted: number; warning?: string }> {
  const key = link.appKey.secret;
  const list = await probe(key, "/sub-users/", fetcher);
  const rows = [list.row];
  if (!list.row.status.startsWith("2")) return { rows, deleted: 0, warning: "The sub-users couldn't be listed, so nothing was deleted. Try again." };
  const appIds = new Set((await db.prepare("SELECT nodemaven_id FROM nodemaven_sub_users").all<{ nodemaven_id: string }>()).results.map((r) => r.nodemaven_id));
  const targets = payloadList(list.body).flatMap((s) => {
    const id = field(s, "id");
    const name = field(s, "proxy_username");
    return typeof id === "string" && UUID.test(id) && typeof name === "string" && name.startsWith(PROBE_PREFIX) && !appIds.has(id) ? [id] : [];
  });
  let deleted = 0;
  for (const [i, id] of targets.entries()) {
    const removed = await probe(key, `/sub-users/?${new URLSearchParams({ id })}`, fetcher, `/sub-users/?id=<probe sub-user ${i + 1} of ${targets.length}>`, "DELETE");
    rows.push(removed.row);
    if (removed.row.status.startsWith("2")) deleted++;
  }
  const failed = targets.length - deleted;
  return { rows, deleted, ...(failed ? { warning: `${failed} probe sub-user${failed === 1 ? " was" : "s were"} NOT deleted. Try again, or delete them in NodeMaven's dashboard, Proxy Setup, Users (names starting with ${PROBE_PREFIX}).` } : {}) };
}

const tableOf = (rows: Row[]) =>
  `<table border="1" cellpadding="6"><thead><tr><th>Call (app's key)</th><th>Status</th><th>Code</th><th>Message</th></tr></thead><tbody>${rows
    .map((r) => `<tr><td>${esc(r.call)}</td><td>${esc(r.status)}</td><td>${esc(r.code)}</td><td>${esc(r.message)}</td></tr>`)
    .join("")}</tbody></table>`;

const warningOf = (warning: string | undefined) => (warning ? `<p role="alert" style="color: #b00020; font-weight: 700;">${esc(warning)}</p>` : "");

// One POST button; it turns off after one press.
const actionForm = (action: string, label: string, about: string, hidden = "") =>
  `<form method="post" action="${esc(NODEMAVEN_DIAG_PATH)}" style="margin-top: 16px;" onsubmit="this.querySelector('button').disabled = true;"><input type="hidden" name="action" value="${esc(action)}">${hidden}<p>${esc(about)}</p><button type="submit" style="min-height: 44px; padding: 0 16px;">${esc(label)}</button></form>`;

// The test sub-user's login, shown once on this no-store page: the gateway,
// its plain name and password, a name targeted at India, Maharashtra on a
// 10-minute sticky session (the app's own session format, session.ts;
// "maharashtra" is the value NodeMaven's regions list gave at 07:37 UTC), and
// NodeMaven's own curl check. Then the button that deletes it by id.
function loginOf(login: { username: string; password: string; id: string }): string {
  const targeted = sessionUsername({ subUser: login.username, state: "maharashtra", sid: newSessionId(), ttlSeconds: 600 });
  const gateway = `${GATEWAY_HOST}:${GATEWAY_HTTP_PORT}`;
  const cell = (v: string) => `<td><code style="overflow-wrap: anywhere;">${esc(v)}</code></td>`;
  return `<p role="alert" style="font-weight: 700;">Shown once: copy it now. The app keeps none of it. Its traffic is limited to 1 MB.</p>
<div style="overflow-x: auto;"><table border="1" cellpadding="6"><tbody>
<tr><th scope="row">Gateway (HTTP)</th>${cell(gateway)}</tr>
<tr><th scope="row">Username</th>${cell(login.username)}</tr>
<tr><th scope="row">Password</th>${cell(login.password)}</tr>
<tr><th scope="row">Username for India, Maharashtra, sticky 10 min</th>${cell(targeted)}</tr>
<tr><th scope="row">Try it (NodeMaven's own check)</th>${cell(`curl -x http://${targeted}:${login.password}@${gateway} http://ip-api.com -v`)}</tr>
</tbody></table></div>
${actionForm("delete-test", "Delete the test sub-user", "Deletes this test sub-user by its id, then checks it is gone.", `<input type="hidden" name="id" value="${esc(login.id)}">`)}`;
}

export async function handleNodeMavenDiag(request: Request, deps: { db: D1Database; vault: OwnerVault; fetcher?: typeof fetch }): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405 });
  if (!isSandbox()) return new Response("Not found", { status: 404 });
  const url = new URL(request.url);
  // A form posted from another site is refused, as on the card.
  const origin = request.headers.get("origin");
  if (request.method === "POST" && origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
  const link = await readLink(deps.db, deps.vault);
  const fetcher = deps.fetcher ?? fetch;
  const readAt = new Date().toISOString();
  let body: string;
  if (!link) {
    body = "<p>NodeMaven is not connected, so there is no app key to try.</p>";
  } else if (request.method === "POST") {
    const form = await request.formData();
    const action = String(form.get("action") ?? "");
    const back = `<p><a href="${esc(NODEMAVEN_DIAG_PATH)}">Back to the diagnostic page</a></p>
<script>history.replaceState(null, "", ${JSON.stringify(NODEMAVEN_DIAG_PATH)});</script>`;
    if (action === "probe") {
      const result = await writeProbe(link, fetcher);
      const exit = result.exit ? `<p><strong>Exit (NodeMaven's check):</strong> ${esc(result.exit)}</p>` : "";
      body = `<h2 style="font-size: 16px;">Sub-user write probe</h2><p>Made with the app's key (${esc(APP_KEY_NAME)}) at ${esc(readAt)}. No name, id, password or body is shown.</p>${warningOf(result.warning)}${exit}<div style="overflow-x: auto;">${tableOf(result.rows)}</div>${back}`;
    } else if (action === "create-test") {
      const result = await createTestSubUser(link, fetcher);
      body = `<h2 style="font-size: 16px;">Test sub-user</h2>${warningOf(result.warning)}${result.login ? loginOf(result.login) : ""}<div style="overflow-x: auto;">${tableOf(result.rows)}</div>${back}`;
    } else if (action === "delete-test") {
      const result = await deleteTestSubUser(link, fetcher, String(form.get("id") ?? ""));
      const said = result.warning ? "" : "<p><strong>The test sub-user is gone.</strong></p>";
      body = `<h2 style="font-size: 16px;">Delete the test sub-user</h2>${warningOf(result.warning)}${said}<div style="overflow-x: auto;">${tableOf(result.rows)}</div>${back}`;
    } else if (action === "delete-leftovers") {
      const result = await deleteLeftovers(deps.db, link, fetcher);
      body = `<h2 style="font-size: 16px;">Delete every leftover probe sub-user</h2>${warningOf(result.warning)}<p><strong>Deleted ${result.deleted} probe sub-user${result.deleted === 1 ? "" : "s"}</strong> (names starting with ${esc(PROBE_PREFIX)}; the app's own are never touched).</p><div style="overflow-x: auto;">${tableOf(result.rows)}</div>${back}`;
    } else {
      return new Response("Unknown action", { status: 400 });
    }
  } else {
    const rows = await probeAll(deps.db, deps.vault, link, fetcher);
    body = `<p>Each call made once with the app's key (${esc(APP_KEY_NAME)}), at ${esc(readAt)}. No body or key is shown; nothing is created or deleted.</p>
<div style="overflow-x: auto;">${tableOf(rows)}</div>
${actionForm("probe", "Run the sub-user write probe", "The write probe creates one throwaway sub-user (1 MB limit), runs NodeMaven's location check with it (India, Maharashtra, sticky), reads it, deletes it at once and checks it is gone.")}
${actionForm("create-test", "Create a test sub-user and show its login once", "Creates one test sub-user (1 MB limit) and shows its proxy login on the next page only, with a button there to delete it. The app keeps none of it.")}
${actionForm("delete-leftovers", "Delete every leftover probe sub-user", `Lists the sub-users and deletes only those whose name starts with ${PROBE_PREFIX}, in case a test sub-user's id was lost.`)}`;
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>NodeMaven key diagnostic</title></head>
<body style="font-family: system-ui, sans-serif; padding: 16px;"><h1 style="font-size: 18px;">NodeMaven key diagnostic</h1>
${body}</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
