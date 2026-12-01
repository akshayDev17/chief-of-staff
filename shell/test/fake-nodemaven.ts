// A stand-in for NodeMaven's account API, for tests only. Every request is
// checked against NodeMaven's documented method, path, query, header and
// body, and every answer has NodeMaven's documented shape: its API reference,
// https://dashboard.nodemaven.com/documentation/v2/ (OpenAPI 3.0.3, served
// without sign-in, read 2026-11-30), and https://docs.nodemaven.com/proxy-api/
// (read 2026-11-30). Each check and answer names the schema it follows. The
// values (keys, ids, state codes, figures) are made up: no real NodeMaven
// account, key or answer is used, and nothing here reaches NodeMaven.
//
// A request that breaks the documented shape is answered 422 and recorded
// in `violations`, which each test expects to be empty.

export const API = "https://api.nodemaven.com/api/v2/base";
// Made up: the owner's own API key, as pasted on the card.
export const OWNER_KEY = "ownerkey0000example0000notreal";

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  key: string | undefined;
  body?: unknown;
}

// Region (OpenAPI components.schemas.Region): code, name, country, effective_availability.
const region = (code: string, name: string) => ({ code, name, country: { code: "in", name: "India" }, effective_availability: "high", udp_supported: false, quic_supported: false });

export interface Failure {
  status: number;
  body?: unknown;
}

export function fakeNodeMaven() {
  const calls: Call[] = [];
  const violations: string[] = [];
  const keys = new Set<string>([OWNER_KEY]);
  const appKeys = new Map<string, string>(); // id -> secret, the keys still valid
  // Every sub-key on the account as GET /api-keys lists it (ApiKeyResponse),
  // revoked ones kept with `enabled: false`, since a revoke is a soft delete.
  const subKeys = new Map<string, { id: string; name: string; enabled: boolean; expires_at: string | null; created_at: string }>();
  const subUsers = new Map<string, { proxy_username: string; proxy_password: string }>();
  let minted = 0;
  const state = {
    regions: [region("maharashtra", "Maharashtra"), region("karnataka", "Karnataka"), region("tamil_nadu", "Tamil Nadu")],
    // AccountStatusResponse: traffic_allowed, reason_code, reason, subscription, restrictions, balance.
    account: {
      traffic_allowed: true,
      reason_code: "ok",
      reason: "",
      subscription: { status: "active", plan_name: "Trial", enabled: true, valid_until: null as string | null },
      restrictions: [] as Array<{ code: string; detail: string }>,
      balance: { traffic_remaining: 612_000_000, updated_at: "2026-12-14T14:23:00Z" },
    },
    subUsersOn: true,
    // Each sub-user's daily bytes, by its username (StatisticsDataResponse.data).
    data: new Map<string, number[]>(),
    fail: {} as Partial<Record<"mint" | "revoke" | "regions" | "account" | "subUser" | "stats" | "listKeys" | "revokeAll", Failure>>,
    // POST /api-keys/revoke-all answers 403 to a sub-key, taking only the owner's main key.
    revokeAllMainKeyOnly: false,
    // Answer 201 without these ApiKeyCreateResponse fields.
    mintWithout: [] as string[],
  };

  const reply = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers: body === undefined ? {} : { "content-type": "application/json" } });
  const broke = (what: string) => {
    violations.push(what);
    return reply(422, { error: { code: "validation_error", message: what, retryable: false, details: [] } });
  };
  // UnifiedErrorResponse { error: { code, message, retryable } }.
  const unified = (status: number, code: string, message: string) => reply(status, { error: { code, message, retryable: false } });
  const failed = (f: Failure | undefined) => (f ? reply(f.status, f.body) : undefined);
  const nameOk = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9_]{9,100}$/.test(s);
  const date = /^(\d\d)-(\d\d)-(\d{4})$/;

  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.href.startsWith(`${API}/`)) return broke(`not NodeMaven's API base: ${url.origin}${url.pathname}`);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    // "Authorization: x-api-key YOUR_API_KEY" ("the prefix is x-api-key, not Bearer").
    const key = auth.startsWith("x-api-key ") ? auth.slice("x-api-key ".length) : undefined;
    let body: unknown;
    if (init?.body !== undefined && init.body !== null) {
      if (headers.get("content-type") !== "application/json") return broke("a body without content-type application/json");
      try {
        body = JSON.parse(String(init.body));
      } catch {
        return broke("a body that is not JSON");
      }
    }
    const path = url.pathname.slice("/api/v2/base".length);
    calls.push({ method, path, query: url.searchParams, key, ...(body === undefined ? {} : { body }) });
    if (!key) return broke(`no x-api-key header on ${method} ${path}`);
    // A key NodeMaven does not accept: 403, as documented for GET /users/me.
    if (!keys.has(key)) return unified(403, "invalid_api_key", "Invalid API key.");

    // POST /api-keys: ApiKeyCreateRequest { name (<= 255), expires_at (date-time, nullable) } -> 201 ApiKeyCreateResponse.
    if (method === "POST" && path === "/api-keys") {
      const b = body as Record<string, unknown> | undefined;
      if (!b || typeof b.name !== "string" || !b.name || b.name.length > 255) return broke("ApiKeyCreateRequest needs a name of at most 255 characters");
      if ("expires_at" in b && b.expires_at !== null && typeof b.expires_at !== "string") return broke("expires_at is a date-time or null");
      const f = failed(state.fail.mint);
      if (f) return f;
      minted++;
      const id = `00000000-0000-4000-8000-${String(minted).padStart(12, "0")}`;
      const secret = `appkey${minted}example0000notreal`;
      appKeys.set(id, secret);
      keys.add(secret);
      subKeys.set(id, { id, name: b.name, enabled: true, expires_at: (b.expires_at as string | null | undefined) ?? null, created_at: "2026-11-30T10:00:00Z" });
      const answer: Record<string, unknown> = { id, name: b.name, secret, enabled: true, expires_at: b.expires_at ?? null, created_at: "2026-11-30T10:00:00Z" };
      for (const field of state.mintWithout) delete answer[field];
      return reply(201, answer);
    }
    // DELETE /api-keys/{id}: 204, a soft delete.
    const keyPath = /^\/api-keys\/([^/]+)$/.exec(path);
    if (method === "DELETE" && keyPath) {
      const f = failed(state.fail.revoke);
      if (f) return f;
      const secret = appKeys.get(keyPath[1]!);
      if (!secret) return unified(404, "not_found", "Sub-key not found");
      keys.delete(secret);
      appKeys.delete(keyPath[1]!);
      subKeys.get(keyPath[1]!)!.enabled = false;
      return reply(204);
    }
    // GET /api-keys: no query -> 200 ApiKeyListResponse { results: ApiKeyResponse[] }, never a secret.
    if (method === "GET" && path === "/api-keys") {
      if ([...url.searchParams.keys()].length) return broke("GET /api-keys takes no query parameters");
      return failed(state.fail.listKeys) ?? reply(200, { results: [...subKeys.values()] });
    }
    // POST /api-keys/revoke-all: no body -> 200 ApiKeyRevokeAllResponse { revoked }, every sub-key a soft delete.
    if (method === "POST" && path === "/api-keys/revoke-all") {
      if (body !== undefined) return broke("POST /api-keys/revoke-all takes no body");
      const f = failed(state.fail.revokeAll);
      if (f) return f;
      if (state.revokeAllMainKeyOnly && key !== OWNER_KEY) return unified(403, "forbidden", "Forbidden");
      const live = [...subKeys.values()].filter((k) => k.enabled);
      for (const k of live) k.enabled = false;
      const revoked = live.length;
      for (const secret of appKeys.values()) keys.delete(secret);
      appKeys.clear();
      return reply(200, { revoked });
    }
    // GET /locations/regions/: needs country__code (two underscores), limit (<= 1000) and offset -> PaginatedRegionList { results }.
    if (method === "GET" && path === "/locations/regions/") {
      const q = url.searchParams;
      if (!q.get("country__code")) return broke("regions need country__code");
      if (!q.has("limit") || !q.has("offset")) return broke("locations need limit and offset");
      if (Number(q.get("limit")) > 1000) return broke("limit is at most 1000");
      const f = failed(state.fail.regions);
      if (f) return f;
      return reply(200, { results: q.get("country__code") === "in" ? state.regions : [] });
    }
    // GET /account/ -> AccountStatusResponse.
    if (method === "GET" && path === "/account/") {
      return failed(state.fail.account) ?? reply(200, state.account);
    }
    // POST /sub-users/: SubUserCreateRequest -> 200 SubUserResponse; 400 BadRequestErrorResponse.
    if (method === "POST" && path === "/sub-users/") {
      const b = body as Record<string, unknown> | undefined;
      if (!b || !nameOk(b.proxy_username) || !nameOk(b.proxy_password)) return broke("proxy_username and proxy_password are 9 to 100 of [a-zA-Z0-9_]");
      const f = failed(state.fail.subUser);
      if (f) return f;
      if (!state.subUsersOn) return reply(400, { errors: "You don't have permission to create sub users" });
      if ([...subUsers.values()].some((s) => s.proxy_username === b.proxy_username)) return reply(400, { errors: { proxy_username: ["Username already exists"] } });
      const id = `11111111-0000-4000-8000-${String(subUsers.size + 1).padStart(12, "0")}`;
      subUsers.set(id, { proxy_username: b.proxy_username as string, proxy_password: b.proxy_password as string });
      return reply(200, {
        success: true,
        payload: { id, proxy_username: b.proxy_username, proxy_password: b.proxy_password, is_default_user: false, is_traffic_limited: Boolean(b.is_traffic_limited), used_traffic: 0, traffic_limit: null },
        errors: [],
        description: "Sub-user created",
      });
    }
    // DELETE /sub-users/?id=<uuid>: the id a query parameter -> 204; 404 when none.
    if (method === "DELETE" && path === "/sub-users/") {
      const id = url.searchParams.get("id");
      if (!id) return reply(400, { errors: "ID parameter is required" });
      return subUsers.delete(id) ? reply(204) : reply(404, { detail: "Not found." });
    }
    // GET /statistics/data/: proxy_username, timezone, start/end (dd-mm-yyyy, end after start, at most 30 days) or period -> StatisticsDataResponse { labels, data }.
    if (method === "GET" && path === "/statistics/data/") {
      const q = url.searchParams;
      const username = q.get("proxy_username");
      if (!username) return broke("statistics need proxy_username");
      const period = q.get("period");
      const start = q.get("start");
      const end = q.get("end");
      if (period) {
        if (period !== "today" && period !== "hours24") return reply(400, { error: "Invalid period" });
      } else {
        const s = start && date.exec(start);
        const e = end && date.exec(end);
        if (!s || !e) return reply(400, { error: 'Invalid start or end date format, make sure to use "%d-%m-%Y"' });
        const t = (m: RegExpExecArray) => Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
        if (t(e) <= t(s)) return reply(400, { error: "End date should be after the start date" });
        if (t(e) - t(s) > 30 * 86_400_000) return reply(400, { error: "Difference between start and end dates should be 30 days max" });
      }
      const f = failed(state.fail.stats);
      if (f) return f;
      if (![...subUsers.values()].some((s) => s.proxy_username === username)) return reply(403, { detail: "You do not have permission to access this object." });
      const data = state.data.get(username) ?? [];
      return reply(200, { labels: data.map((_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`), data });
    }
    return broke(`no such NodeMaven endpoint: ${method} ${path}`);
  };

  return { fetch: fetcher as typeof fetch, calls, violations, state, subUsers, appKeys, subKeys, keys };
}
