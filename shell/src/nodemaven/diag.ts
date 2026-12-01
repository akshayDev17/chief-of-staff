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
// The page's one button posts here (a POST, so no reload or prefetch repeats
// it; a form from another site is refused). It answers whether a sub-user the
// app makes can be used as a proxy (writeProbe below): create one throwaway
// sub-user, run NodeMaven's location check with its credentials, read it,
// delete it at once and confirm it is gone. The table shows each call, status
// and message, and the exit country, region and city, never the sub-user's
// name, id or password.

import { DEPLOYMENT_LABEL } from "../deployment-mark";
import { ADMIN_NODEMAVEN_PATH } from "../paths";
import { esc } from "../prices/page";
import { APP_KEY_NAME, NODEMAVEN_API, readRefusal, SUB_USER_PREFIX } from "./api";
import { ALNUM, LOWER_ALNUM, randomText } from "./session";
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
const DELETE_BY_HAND = `In NodeMaven's dashboard, Proxy Setup, Users: delete the newest sub-user whose name starts with ${SUB_USER_PREFIX} (traffic limit 1 MB).`;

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
  const credentials = { proxy_username: `${SUB_USER_PREFIX}${randomText(LOWER_ALNUM, 24)}`, proxy_password: randomText(ALNUM, 40) };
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

const tableOf = (rows: Row[]) =>
  `<table border="1" cellpadding="6"><thead><tr><th>Call (app's key)</th><th>Status</th><th>Code</th><th>Message</th></tr></thead><tbody>${rows
    .map((r) => `<tr><td>${esc(r.call)}</td><td>${esc(r.status)}</td><td>${esc(r.code)}</td><td>${esc(r.message)}</td></tr>`)
    .join("")}</tbody></table>`;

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
    const result = await writeProbe(link, fetcher);
    const warning = result.warning ? `<p role="alert" style="color: #b00020; font-weight: 700;">${esc(result.warning)}</p>` : "";
    const exit = result.exit ? `<p><strong>Exit (NodeMaven's check):</strong> ${esc(result.exit)}</p>` : "";
    body = `<h2 style="font-size: 16px;">Sub-user write probe</h2><p>Made with the app's key (${esc(APP_KEY_NAME)}) at ${esc(readAt)}. No name, id, password or body is shown.</p>${warning}${exit}<div style="overflow-x: auto;">${tableOf(result.rows)}</div>
<p><a href="${esc(NODEMAVEN_DIAG_PATH)}">Back to the read-only table</a></p>
<script>history.replaceState(null, "", ${JSON.stringify(NODEMAVEN_DIAG_PATH)});</script>`;
  } else {
    const rows = await probeAll(deps.db, deps.vault, link, fetcher);
    body = `<p>Each call made once with the app's key (${esc(APP_KEY_NAME)}), at ${esc(readAt)}. No body or key is shown; nothing is created or deleted.</p>
<div style="overflow-x: auto;">${tableOf(rows)}</div>
<form method="post" action="${esc(NODEMAVEN_DIAG_PATH)}" style="margin-top: 16px;" onsubmit="this.querySelector('button').disabled = true;"><p>The write probe creates one throwaway sub-user (1 MB limit), runs NodeMaven's location check with it (India, Maharashtra, sticky), reads it, deletes it at once and checks it is gone.</p><button type="submit" style="min-height: 44px; padding: 0 16px;">Run the sub-user write probe</button></form>`;
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>NodeMaven key diagnostic</title></head>
<body style="font-family: system-ui, sans-serif; padding: 16px;"><h1 style="font-size: 18px;">NodeMaven key diagnostic</h1>
${body}</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
