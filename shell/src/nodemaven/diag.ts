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
// POST /proxy-checks/location is left out: NodeMaven's docs call it a dry run
// that provisions nothing, but do not say it uses no traffic, and it needs a
// sub-user's proxy password.

import { DEPLOYMENT_LABEL } from "../deployment-mark";
import { ADMIN_NODEMAVEN_PATH } from "../paths";
import { esc } from "../prices/page";
import { APP_KEY_NAME, NODEMAVEN_API, readRefusal } from "./api";
import { readLink, type OwnerVault } from "./store";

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

async function probe(appKey: string, path: string, fetcher: typeof fetch): Promise<Row> {
  const call = `GET ${path}`;
  let response: Response;
  try {
    response = await fetcher(`${NODEMAVEN_API}${path}`, {
      method: "GET",
      headers: { authorization: `x-api-key ${appKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { call, status: "no answer", code: "", message: "NodeMaven did not answer" };
  }
  const text = await response.text();
  if (response.ok) return { call, status: String(response.status), code: "", message: "OK (body not shown)" };
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  const refusal = readRefusal(response.status, body);
  return { call, status: String(response.status), code: refusal.code ?? "", message: refusal.message.slice(0, 300) };
}

export async function handleNodeMavenDiag(request: Request, deps: { db: D1Database; vault: OwnerVault; fetcher?: typeof fetch }): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  if (!isSandbox()) return new Response("Not found", { status: 404 });
  const link = await readLink(deps.db, deps.vault);
  const fetcher = deps.fetcher ?? fetch;
  const rows = link ? await Promise.all(CALLS.map((path) => probe(link.appKey.secret, path, fetcher))) : [];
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
