// THROWAWAY DIAGNOSTIC (AKS-182): never a PR, never merged. The sandbox's
// Admin · NodeMaven card was refused GET /api-keys with the app's sub-key
// ("You do not have permission to perform this action."), so this one
// read-only page shows what NodeMaven answers that key on each call below:
// the HTTP status and NodeMaven's own error code and message. It never shows
// a response body (the sub-users list carries proxy passwords) or any key.
// It creates, changes and deletes nothing at NodeMaven.
//
//   GET /sandbox/chief-of-staff/admin/nodemaven/diag   owner only, sandbox only
//
// It also reads a single sub-user (GET /sub-users/?id=) and, for the app's own
// sub-user, today's data (GET /statistics/data/), the rest of T28's reads.
// POST /sub-users/ is never called: it creates a sub-user. POST
// /proxy-checks/location is left out: NodeMaven's docs call it a dry run that
// provisions nothing, but do not say it uses no traffic, and it needs a
// sub-user's proxy password. Both are listed in the table as skipped.

import { DEPLOYMENT_LABEL } from "../deployment-mark";
import { ADMIN_NODEMAVEN_PATH } from "../paths";
import { esc } from "../prices/page";
import { APP_KEY_NAME, NODEMAVEN_API, readRefusal } from "./api";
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
async function probe(appKey: string, path: string, fetcher: typeof fetch, label = path): Promise<{ row: Row; body: unknown }> {
  const call = `GET ${label}`;
  let response: Response;
  try {
    response = await fetcher(`${NODEMAVEN_API}${path}`, {
      method: "GET",
      headers: { authorization: `x-api-key ${appKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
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
  return { row: { call, status: String(response.status), code: refusal.code ?? "", message: refusal.message.slice(0, 300) }, body: undefined };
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
  rows.push(skipped("POST /sub-users/", "Not called: it creates a sub-user (needs the owner's go)"));
  rows.push(skipped("POST /proxy-checks/location", "Not called: documented as a dry run, not as using no traffic, and it needs a sub-user's password"));
  return rows;
}

export async function handleNodeMavenDiag(request: Request, deps: { db: D1Database; vault: OwnerVault; fetcher?: typeof fetch }): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  if (!isSandbox()) return new Response("Not found", { status: 404 });
  const link = await readLink(deps.db, deps.vault);
  const fetcher = deps.fetcher ?? fetch;
  const rows = link ? await probeAll(deps.db, deps.vault, link, fetcher) : [];
  const readAt = new Date().toISOString();
  const table = link
    ? `<table border="1" cellpadding="6"><thead><tr><th>Call (app's key)</th><th>Status</th><th>Code</th><th>Message</th></tr></thead><tbody>${rows
        .map((r) => `<tr><td>${esc(r.call)}</td><td>${esc(r.status)}</td><td>${esc(r.code)}</td><td>${esc(r.message)}</td></tr>`)
        .join("")}</tbody></table>`
    : "<p>NodeMaven is not connected, so there is no app key to try.</p>";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>NodeMaven key diagnostic</title></head>
<body style="font-family: system-ui, sans-serif; padding: 16px;"><h1 style="font-size: 18px;">NodeMaven key diagnostic (read only)</h1>
<p>Each call made once with the app's key (${esc(APP_KEY_NAME)}), at ${esc(readAt)}. No body or key is shown; nothing is created or deleted.</p>
<div style="overflow-x: auto;">${table}</div></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
