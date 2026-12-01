// NodeMaven's account API (T28): the calls the Admin · NodeMaven card and
// the on/off condition make, each with its key in `Authorization: x-api-key`.
// Every request and response shape here is NodeMaven's documented one: its
// API reference, https://dashboard.nodemaven.com/documentation/v2/ (OpenAPI
// 3.0.3, served without sign-in), and its pages under
// https://docs.nodemaven.com/proxy-api/ (both read 2026-11-30). Where a
// shape is not documented, the comment says so and the code refuses rather
// than guesses.
//
//   mintAppKey(ownerKey) -> { id, secret }        POST   /api-keys   named APP_KEY_NAME
//   revokeAppKey(appKey, id) -> void              DELETE /api-keys/{id}
//   readApiKeys(appKey) -> ApiKeyRow[]            GET    /api-keys
//   revokeEveryKey(key) -> number | undefined     POST   /api-keys/revoke-all
//   readIndianStates(appKey) -> State[]           GET    /locations/regions/?country__code=in
//   readAccountStatus(appKey) -> AccountStatus    GET    /account/
//   createSubUser(appKey, credentials) -> id      POST   /sub-users/
//   readDataUsedThisMonth(appKey, username) -> bytes   GET /statistics/data/
//
// Each answers its value or a NodeMavenRefusal: the status (0 when NodeMaven
// did not answer) with NodeMaven's own error code and message where its body
// has them. No key is ever put in a refusal, an error or a log.

export const NODEMAVEN_API = "https://api.nodemaven.com/api/v2/base";
export const NODEMAVEN_DASHBOARD = "https://dashboard.nodemaven.com/";
// What the deployment's own things are named on the owner's NodeMaven
// account (AKS-32, AKS-180): its key, and the start of each sub-user's name.
// The real app and the sandbox may share one account, so each deployment's
// are its own and told apart by name in NodeMaven's dashboard. Both are
// written into the Worker when it is built: `define.COS_NODEMAVEN_KEY_NAME`
// and `define.COS_NODEMAVEN_SUBUSER_PREFIX`, "chief-of-staff" and "cos_" in
// wrangler.jsonc (the real app, and the tests), "chief-of-staff-sandbox" and
// "cos_sbx_" in wrangler.sandbox.jsonc. The sandbox's config is refused
// unless both are its own (src/release/sandbox-config.ts).
declare const COS_NODEMAVEN_KEY_NAME: string;
declare const COS_NODEMAVEN_SUBUSER_PREFIX: string;
export const APP_KEY_NAME = COS_NODEMAVEN_KEY_NAME;
export const SUB_USER_PREFIX = COS_NODEMAVEN_SUBUSER_PREFIX;

const TIMEOUT_MS = 15_000;

export interface NodeMavenRefusal {
  // 0: NodeMaven did not answer (a network failure or the timeout).
  status: number;
  // NodeMaven's own error code (`error.code` of its unified error body,
  // e.g. `sub_keys_limit_reached`), when the body carries one.
  code?: string;
  message: string;
}

export type Answer<T> = { ok: true; value: T } | { ok: false; refusal: NodeMavenRefusal };

const refused = <T>(refusal: NodeMavenRefusal): Answer<T> => ({ ok: false, refusal });

// NodeMaven's error bodies come in four documented shapes: the unified
// envelope `{ error: { code, message, retryable } }` (UnifiedErrorResponse),
// `{ errors: "<text>" | { field: [text] } }` (BadRequestErrorResponse, as the
// sub-users examples show), `{ detail }` (ErrorResponse) and
// `{ error: "<text>" }` (the statistics examples).
export function readRefusal(status: number, body: unknown): NodeMavenRefusal {
  const b = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const error = b.error;
  if (typeof error === "object" && error !== null) {
    const e = error as Record<string, unknown>;
    return { status, ...(typeof e.code === "string" ? { code: e.code } : {}), message: typeof e.message === "string" ? e.message : `HTTP ${status}` };
  }
  if (typeof error === "string") return { status, message: error };
  if (typeof b.detail === "string") return { status, message: b.detail };
  const errors = b.errors;
  if (typeof errors === "string") return { status, message: errors };
  if (typeof errors === "object" && errors !== null) {
    const lines = Object.values(errors as Record<string, unknown>).flatMap((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []));
    if (lines.length) return { status, message: lines.join(" ") };
  }
  return { status, message: `HTTP ${status}` };
}

async function send(fetcher: typeof fetch, key: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown } | NodeMavenRefusal> {
  let response: Response;
  try {
    response = await fetcher(`${NODEMAVEN_API}${path}`, {
      method,
      headers: { authorization: `x-api-key ${key}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { status: 0, message: "NodeMaven did not answer" };
  }
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return { status: response.status, body: parsed };
}

const isRefusal = (r: { status: number; body: unknown } | NodeMavenRefusal): r is NodeMavenRefusal => "message" in r;
const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

// The app's own key, minted once with the owner's key at Connect (AKS-32).
// Documented: POST /api-keys with ApiKeyCreateRequest { name, expires_at }
// answers 201 ApiKeyCreateResponse { id, name, secret, enabled, expires_at,
// created_at }; 409 when the account has reached its sub-keys limit, 422 for
// an invalid body. `id` is listed but not marked required in the schema, so
// an answer without it is refused: the app could never revoke that key.
// What a key NodeMaven does not accept answers is not documented for this
// endpoint; GET /users/me documents 403 for it.
export async function mintAppKey(ownerKey: string, fetcher: typeof fetch = fetch): Promise<Answer<{ id: string; secret: string }>> {
  const r = await send(fetcher, ownerKey, "POST", "/api-keys", { name: APP_KEY_NAME, expires_at: null });
  if (isRefusal(r)) return refused(r);
  if (r.status !== 201 && r.status !== 200) return refused(readRefusal(r.status, r.body));
  const b = record(r.body);
  const id = b?.id;
  const secret = b?.secret;
  if (typeof secret !== "string" || !secret) return refused({ status: r.status, message: "NodeMaven's answer had no key in it" });
  if (typeof id !== "string" || !id) return refused({ status: r.status, message: "NodeMaven's answer did not say the new key's id" });
  return { ok: true, value: { id, secret } };
}

// Documented: DELETE /api-keys/{id} revokes a sub-key (a soft delete),
// 204 with no body. Whether a sub-key may revoke itself is not documented;
// the app holds no other key to do it with.
export async function revokeAppKey(appKey: string, id: string, fetcher: typeof fetch = fetch): Promise<Answer<void>> {
  const r = await send(fetcher, appKey, "DELETE", `/api-keys/${encodeURIComponent(id)}`);
  if (isRefusal(r)) return refused(r);
  return r.status === 204 || r.status === 200 ? { ok: true, value: undefined } : refused(readRefusal(r.status, r.body));
}

// One sub-key on the account, as GET /api-keys lists it. Never its secret:
// NodeMaven's list does not carry one.
export interface ApiKeyRow {
  id: string;
  name: string;
  createdAt: string;
  // null: the key never expires.
  expiresAt: string | null;
  // NodeMaven's `enabled`; false is read as revoked (see readApiKeys).
  enabled: boolean;
}

// Every sub-key on the account (AKS-182): NodeMaven's dashboard lists only
// the main key, so this is the owner's one view of the extra keys.
// Documented (docs.nodemaven.com/proxy-api/api-keys and the OpenAPI
// reference, read 2026-12-01): GET /api-keys, no query parameters and no
// paging, answers 200 ApiKeyListResponse { results: ApiKeyResponse[] }, an
// ApiKeyResponse { id (<= 36), name, enabled, expires_at (date-time,
// nullable), created_at } with `name` and `created_at` required. Revoking is
// documented as a soft delete that marks the record revoked, but no field is
// named for that; `enabled` is the only candidate, so a key NodeMaven lists
// with `enabled: false` is shown as revoked, and one without `enabled` as on.
export async function readApiKeys(appKey: string, fetcher: typeof fetch = fetch): Promise<Answer<ApiKeyRow[]>> {
  const r = await send(fetcher, appKey, "GET", "/api-keys");
  if (isRefusal(r)) return refused(r);
  if (r.status !== 200) return refused(readRefusal(r.status, r.body));
  const results = record(r.body)?.results;
  if (!Array.isArray(results)) return refused({ status: r.status, message: "NodeMaven's answer had no list of keys" });
  const rows = results.flatMap((row): ApiKeyRow[] => {
    const o = record(row);
    if (!o || typeof o.name !== "string" || typeof o.created_at !== "string") return [];
    return [{ id: typeof o.id === "string" ? o.id : "", name: o.name, createdAt: o.created_at, expiresAt: typeof o.expires_at === "string" ? o.expires_at : null, enabled: o.enabled !== false }];
  });
  return { ok: true, value: rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
}

// Revokes every sub-key on the account at once, the calling key's own
// included when it is one (AKS-182, the emergency button). Documented:
// POST /api-keys/revoke-all, no body, answers 200 ApiKeyRevokeAllResponse
// { revoked (integer, required) }, "a soft delete"; NodeMaven's page warns
// that every integration using a sub-key "stops working immediately". No
// error status is documented for it, nor whether a sub-key may call it; the
// card treats 401 and 403 as NodeMaven refusing that key. The count is
// answered when NodeMaven gives one; a 200 without it is still done.
export async function revokeEveryKey(key: string, fetcher: typeof fetch = fetch): Promise<Answer<number | undefined>> {
  const r = await send(fetcher, key, "POST", "/api-keys/revoke-all");
  if (isRefusal(r)) return refused(r);
  if (r.status !== 200 && r.status !== 204) return refused(readRefusal(r.status, r.body));
  const revoked = record(r.body)?.revoked;
  return { ok: true, value: typeof revoked === "number" && Number.isFinite(revoked) ? revoked : undefined };
}

export interface IndianState {
  // NodeMaven's own value, the one a session username carries.
  code: string;
  name: string;
}

// Documented: GET /locations/regions/ needs `country__code` (two
// underscores), `limit` (at most 1000) and `offset`, and answers 200
// PaginatedRegionList { results: Region[] }, a Region { code, name, country,
// effective_availability, ... }. India's states and union territories fit
// one page of 1000. Sorted by name for the card's list.
export async function readIndianStates(appKey: string, fetcher: typeof fetch = fetch): Promise<Answer<IndianState[]>> {
  const query = new URLSearchParams({ country__code: "in", connection_type: "residential", limit: "1000", offset: "0" });
  const r = await send(fetcher, appKey, "GET", `/locations/regions/?${query}`);
  if (isRefusal(r)) return refused(r);
  if (r.status !== 200) return refused(readRefusal(r.status, r.body));
  const results = record(r.body)?.results;
  if (!Array.isArray(results)) return refused({ status: r.status, message: "NodeMaven's answer had no list of states" });
  const states = results.flatMap((row) => {
    const o = record(row);
    return o && typeof o.code === "string" && o.code && typeof o.name === "string" && o.name ? [{ code: o.code, name: o.name }] : [];
  });
  return { ok: true, value: states.sort((a, b) => a.name.localeCompare(b.name)) };
}

export interface AccountStatus {
  // Whether the account can send traffic right now, and when it cannot, the
  // first failing reason (account_inactive, subscription_expired,
  // subscription_inactive, traffic_limit_reached; `ok` otherwise).
  trafficAllowed: boolean;
  reasonCode: string;
  reason: string;
  // Traffic left, in bytes.
  trafficLeftBytes: number;
  plan: string;
}

// Documented: GET /account/ answers 200 AccountStatusResponse {
// traffic_allowed, reason_code, reason, subscription { status, plan_name,
// enabled, valid_until }, restrictions, balance { traffic_remaining (bytes),
// updated_at } }, its description naming the reason codes in priority order.
// One read gives both the on/off condition and the traffic left.
// balance.updated_at is not used: documented only as a date-time,
// "user.traffic_state.data_updated", with no zone, and the live account
// answered a time hours after the read. The card says when the app read it.
export async function readAccountStatus(appKey: string, fetcher: typeof fetch = fetch): Promise<Answer<AccountStatus>> {
  const r = await send(fetcher, appKey, "GET", "/account/");
  if (isRefusal(r)) return refused(r);
  if (r.status !== 200) return refused(readRefusal(r.status, r.body));
  const b = record(r.body);
  const balance = record(b?.balance);
  const left = balance?.traffic_remaining;
  if (!b || typeof b.traffic_allowed !== "boolean" || typeof left !== "number" || !Number.isFinite(left)) {
    return refused({ status: r.status, message: "NodeMaven's answer did not say whether the account can send traffic" });
  }
  return {
    ok: true,
    value: {
      trafficAllowed: b.traffic_allowed,
      reasonCode: typeof b.reason_code === "string" ? b.reason_code : "",
      reason: typeof b.reason === "string" ? b.reason : "",
      trafficLeftBytes: Math.max(0, left),
      plan: typeof record(b.subscription)?.plan_name === "string" ? (record(b.subscription)!.plan_name as string) : "",
    },
  };
}

// The error NodeMaven documents when the account has sub-users switched off:
// 400 `You don't have permission to create sub users`.
export const SUB_USERS_OFF = "You don't have permission to create sub users";

// Documented: POST /sub-users/ with SubUserCreateRequest { proxy_username,
// proxy_password (each 9 to 100 of [a-zA-Z0-9_]), is_traffic_limited,
// traffic_limit } answers 200 SubUserResponse { success, payload {
// id (uuid), proxy_username, ... }, errors, description }; 400 with
// `errors` (the switched-off message, or per-field lists such as "Username
// already exists").
export async function createSubUser(appKey: string, credentials: { username: string; password: string }, fetcher: typeof fetch = fetch): Promise<Answer<{ id: string }>> {
  const r = await send(fetcher, appKey, "POST", "/sub-users/", { proxy_username: credentials.username, proxy_password: credentials.password, is_traffic_limited: false });
  if (isRefusal(r)) return refused(r);
  if (r.status !== 200 && r.status !== 201) {
    const refusal = readRefusal(r.status, r.body);
    return refused(refusal.message.includes(SUB_USERS_OFF) ? { ...refusal, code: "sub_users_off" } : refusal);
  }
  const id = record(record(r.body)?.payload)?.id;
  if (typeof id !== "string" || !id) return refused({ status: r.status, message: "NodeMaven's answer did not say the new sub-user's id" });
  return { ok: true, value: { id } };
}

const ddmmyyyy = (day: string): string => `${day.slice(8, 10)}-${day.slice(5, 7)}-${day.slice(0, 4)}`;

// The data a sub-user used this UTC month, the 1st to today.
// Documented: GET /statistics/data/ takes `proxy_username` (the base proxy
// username, no targeting or session suffixes: a sub-user's own name),
// `timezone`, `start` and `end` as dd-mm-yyyy at most 30 days apart, with
// the end after the start, or `period` (`today`, `hours24`), and
// `request_source` (`proxy`, `browser`); it answers 200
// StatisticsDataResponse { labels: [date], data: [bytes] }. On the 1st the
// month is today alone, asked as `period=today`, since a range must end
// after it starts; the 1st to the 31st is 30 days apart, within the limit.
export async function readDataUsedThisMonth(appKey: string, username: string, now: Date, fetcher: typeof fetch = fetch): Promise<Answer<number>> {
  const today = now.toISOString().slice(0, 10);
  const query = new URLSearchParams({ proxy_username: username, timezone: "UTC", request_source: "proxy" });
  if (today.endsWith("-01")) query.set("period", "today");
  else {
    query.set("start", ddmmyyyy(`${today.slice(0, 8)}01`));
    query.set("end", ddmmyyyy(today));
  }
  const r = await send(fetcher, appKey, "GET", `/statistics/data/?${query}`);
  if (isRefusal(r)) return refused(r);
  if (r.status !== 200) return refused(readRefusal(r.status, r.body));
  const data = record(r.body)?.data;
  if (!Array.isArray(data) || data.some((n) => typeof n !== "number" || !Number.isFinite(n))) return refused({ status: r.status, message: "NodeMaven's answer had no data figures" });
  return { ok: true, value: (data as number[]).reduce((sum, n) => sum + Math.max(0, n), 0) };
}
