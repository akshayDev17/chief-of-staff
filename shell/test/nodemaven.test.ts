// T28, the parts that need only the vault: Connect NodeMaven, the Admin ·
// NodeMaven card, the state, sub-users, the session username, when NodeMaven
// can be used, and the proxy cost. Every NodeMaven call goes to a stand-in
// (fake-nodemaven.ts) that holds each request to NodeMaven's documented
// shape and answers with its documented schemas, made-up values. No real
// NodeMaven account or key is touched.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRefusal } from "../src/nodemaven/api";
import { openSession, readGate } from "../src/nodemaven/gate";
import { dataText, handleNodeMaven, moneyText } from "../src/nodemaven/page";
import { newSessionId, sessionUsername, ttlText } from "../src/nodemaven/session";
import { readLink } from "../src/nodemaven/store";
import { vaultItems } from "../src/vault";
import { fakeNodeMaven, OWNER_KEY } from "./fake-nodemaven";
import { pageScripts, runScript, type Sent } from "./script-dom";
import { dumpEveryTable, userFor, VAULT_KEY } from "./test-plugin";

const NOW = new Date("2026-12-14T10:00:00Z");
const ORIGIN = "https://cos.example.com";
const BASE = `${ORIGIN}/chief-of-staff/admin/nodemaven`;

let nm: ReturnType<typeof fakeNodeMaven>;
let ownerId: string;
let cookie = "";

const vault = () => vaultItems(env.DB, { VAULT_KEY });
const deps = (now = NOW) => ({ db: env.DB, vault: vault(), fetcher: nm.fetch, userId: ownerId, now });

const handle = async (request: Request, now = NOW) => {
  const response = await handleNodeMaven(request, deps(now));
  const set = response.headers.get("set-cookie");
  if (set) cookie = set.includes("Max-Age=0") ? "" : set.split(";")[0]!;
  return response;
};
const headers = (json: boolean, extra: Record<string, string> = {}) => ({ ...(json ? { accept: "application/json" } : {}), ...(cookie ? { cookie } : {}), ...extra });
const post = (verb: string, fields: Record<string, string> = {}, json = true) =>
  handle(new Request(`${BASE}/${verb}`, { method: "POST", body: new URLSearchParams(fields), headers: headers(json, { origin: ORIGIN }) }));
const get = (query = "", json = false, now = NOW) => handle(new Request(`${BASE}${query}`, { headers: headers(json) }), now);
const main = async (r: Response) => (await r.json()) as { main: string; focus?: string; view: string };
// The page's text outside tags and collapsed details, squeezed.
const text = (html: string) =>
  html
    .replace(/<details>[\s\S]*?<\/details>|<details class="small">[\s\S]*?<\/details>/g, " ")
    .replace(/<script>[\s\S]*?<\/script>|<style>[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .replace(/ ([,.])/g, "$1");

// Connects with the owner's key and chooses Maharashtra, as the owner would.
async function connectAndChoose(): Promise<void> {
  expect((await post("connect", { api_key: OWNER_KEY })).status).toBe(200);
  expect((await post("state", { state: "maharashtra" })).status).toBe(200);
}

beforeEach(async () => {
  nm = fakeNodeMaven();
  cookie = "";
  ownerId = (await userFor("owner-sub")).id;
});
afterEach(() => expect(nm.violations).toEqual([]));

describe("the session username", () => {
  it("is built in NodeMaven's documented order, with the state, a new 13-character id and the length", () => {
    const sid = newSessionId();
    expect(sid).toMatch(/^[a-z0-9]{13}$/);
    expect(sessionUsername({ subUser: "cos_abcdefghijkl", state: "maharashtra", sid, ttlSeconds: 86_400 })).toBe(
      `cos_abcdefghijkl-country-in-region-maharashtra-sid-${sid}-ttl-24h-filter-medium-norotate-true`,
    );
  });

  it("writes a space in the state's value as an underscore", () => {
    expect(sessionUsername({ subUser: "cos_abcdefghijkl", state: "tamil nadu", sid: "abc123", ttlSeconds: 600 })).toBe(
      "cos_abcdefghijkl-country-in-region-tamil_nadu-sid-abc123-ttl-10m-filter-medium-norotate-true",
    );
  });

  it("writes the length in lowercase units, within NodeMaven's 60 seconds to 24 hours", () => {
    expect(ttlText(500)).toBe("8m20s");
    expect(ttlText(60)).toBe("1m");
    expect(ttlText(3_661)).toBe("1h1m1s");
    expect(() => ttlText(59)).toThrow();
    expect(() => ttlText(86_401)).toThrow();
  });

  it("refuses a part NodeMaven would not read: a hyphen ends a value", () => {
    expect(() => sessionUsername({ subUser: "cos_abcdefghijkl", state: "uttar-pradesh", sid: "abc", ttlSeconds: 600 })).toThrow();
    expect(() => sessionUsername({ subUser: "short", state: "goa", sid: "abc", ttlSeconds: 600 })).toThrow();
    expect(() => sessionUsername({ subUser: "cos_abcdefghijkl", state: "goa", sid: "a-b", ttlSeconds: 600 })).toThrow();
  });

  it("gives a different id each time", () => {
    expect(new Set(Array.from({ length: 50 }, newSessionId)).size).toBe(50);
  });
});

describe("Connect NodeMaven", () => {
  it("before connecting, shows the guide's action lines and one field, Connect as the one solid button", async () => {
    const html = await (await get()).text();
    const t = text(html);
    expect(t).toContain("NodeMaven Not connected");
    expect(t).toContain("Sign up at NodeMaven with an email address.");
    expect(t).toContain("Copy your API key: click your email at the bottom of the dashboard's left menu, then Profile, then API key.");
    expect(html).toMatch(/<input id="nm-key" name="api_key" type="password" autocomplete="off"/);
    expect(html.match(/class="btn primary/g)).toHaveLength(1);
    expect(html).toContain('data-k="connect">Connect NodeMaven</button>');
    expect(html).toContain("Checked on 2026&#8209;11&#8209;30");
    expect(nm.calls).toEqual([]);
  });

  it("uses the owner's key for one call, minting the app's own key named chief-of-staff, and keeps only the app's key", async () => {
    const r = await post("connect", { api_key: OWNER_KEY });
    expect(r.status).toBe(200);
    const j = await main(r);
    // Back with the state picker, focused, from NodeMaven's own list.
    expect(j.focus).toBe("state");
    expect(text(j.main)).toContain("Connected. The app made its own key at NodeMaven and did not keep yours. Now choose your state.");
    expect(j.main).toContain('<option value="maharashtra">Maharashtra</option>');
    expect(j.main).toContain('<option value="tamil_nadu">Tamil Nadu</option>');

    // The owner's key went to NodeMaven once, to POST /api-keys.
    const withOwnerKey = nm.calls.filter((c) => c.key === OWNER_KEY);
    expect(withOwnerKey).toEqual([{ method: "POST", path: "/api-keys", query: expect.anything(), key: OWNER_KEY, body: { name: "chief-of-staff", expires_at: null } }]);
    // Every other call used the app's own key.
    const appKey = [...nm.appKeys.values()][0]!;
    expect(nm.calls.filter((c) => c.key !== OWNER_KEY).every((c) => c.key === appKey)).toBe(true);
    expect(nm.calls.find((c) => c.path === "/locations/regions/")!.query.get("country__code")).toBe("in");

    // Kept: the app's key in the owner's vault; the owner's key nowhere.
    const link = await readLink(env.DB, vault());
    expect(link?.appKey.secret).toBe(appKey);
    expect(link?.ownerUserId).toBe(ownerId);
    expect(link?.state).toBeUndefined();
    expect(JSON.stringify(await dumpEveryTable())).not.toContain(OWNER_KEY);
    expect(JSON.stringify(await dumpEveryTable())).not.toContain(appKey);
    const items = (await env.DB.prepare("SELECT name FROM vault_items WHERE user_id = ?").bind(ownerId).all<{ name: string }>()).results.map((i) => i.name);
    expect(items).toEqual(["nodemaven:app-key"]);
    for (const name of items) expect(await vault().read(ownerId, name)).not.toContain(OWNER_KEY);
    expect(j.main).not.toContain(OWNER_KEY);
    expect(j.main).not.toContain(appKey);
  });

  it("asks for the state once, then shows it with Change, the traffic left and that browsers can start", async () => {
    await post("connect", { api_key: OWNER_KEY });
    const r = await post("state", { state: "maharashtra" });
    const j = await main(r);
    const t = text(j.main);
    expect(t).toContain("Every session now goes to Maharashtra.");
    expect(t).toContain("NodeMaven Connected · key in your vault");
    expect(t).toContain("State Maharashtra · Change");
    // As of the app's read (NOW), not NodeMaven's later balance.updated_at.
    expect(t).toContain("Traffic left 612 MB as of 10:00 UTC · Top up");
    expect(t).toContain("Browsers Can start through NodeMaven.");
    expect((await readLink(env.DB, vault()))?.state).toEqual({ code: "maharashtra", name: "Maharashtra" });
    // The state is in the vault, not in D1.
    expect(JSON.stringify(await dumpEveryTable())).not.toContain("maharashtra");
  });

  it("refuses a state NodeMaven does not list, changing nothing", async () => {
    await post("connect", { api_key: OWNER_KEY });
    const r = await post("state", { state: "atlantis" });
    expect(r.status).toBe(400);
    expect(text((await main(r)).main)).toContain("NodeMaven doesn't list that state now. Choose one from the list.");
    expect((await readLink(env.DB, vault()))?.state).toBeUndefined();
  });

  it("changes the state only when the owner chooses another, from the picker with the current one chosen", async () => {
    await connectAndChoose();
    const open = await main(await get("?change=state", true));
    expect(open.main).toContain('<option value="maharashtra" selected>Maharashtra</option>');
    expect(open.main).toContain('data-k="cancel-state">Cancel</a>');
    await post("state", { state: "karnataka" });
    expect((await readLink(env.DB, vault()))?.state).toEqual({ code: "karnataka", name: "Karnataka" });
  });

  it("says plainly when NodeMaven refuses the owner's key, and keeps nothing, never echoing the key", async () => {
    const r = await post("connect", { api_key: "notthekey0000" });
    expect(r.status).toBe(400);
    const j = await main(r);
    expect(j.focus).toBe("key");
    expect(text(j.main)).toContain("NodeMaven didn't accept that API key. Copy it again from Profile, then API key, in NodeMaven's dashboard.");
    expect(j.main).not.toContain("notthekey0000");
    expect(await readLink(env.DB, vault())).toBeUndefined();
  });

  it("says the account has reached its limit of API keys on NodeMaven's 409", async () => {
    nm.state.fail.mint = { status: 409, body: { error: { code: "sub_keys_limit_reached", message: "Sub-keys limit reached", retryable: false } } };
    const j = await main(await post("connect", { api_key: OWNER_KEY }));
    expect(text(j.main)).toContain("Your NodeMaven account has reached its limit of API keys.");
    expect(await readLink(env.DB, vault())).toBeUndefined();
  });

  it("keeps nothing when NodeMaven's answer leaves out the new key's id, since it could never be revoked", async () => {
    nm.state.mintWithout = ["id"];
    const j = await main(await post("connect", { api_key: OWNER_KEY }));
    expect(text(j.main)).toContain("NodeMaven didn't make the app's key. Try again.");
    expect(await readLink(env.DB, vault())).toBeUndefined();
  });

  it("asks for a key when the field is empty, without calling NodeMaven", async () => {
    const j = await main(await post("connect", { api_key: "  " }));
    expect(text(j.main)).toContain("Paste your NodeMaven API key.");
    expect(nm.calls).toEqual([]);
  });

  it("offers Try again when NodeMaven's list of states cannot be read", async () => {
    nm.state.fail.regions = { status: 500, body: { detail: "Server error" } };
    const j = await main(await post("connect", { api_key: OWNER_KEY }));
    expect(text(j.main)).toContain("NodeMaven's list of states couldn't be read: Server error");
    expect(j.main).toContain('data-k="again">Try again</a>');
  });

  it("says the vault key is missing rather than calling NodeMaven", async () => {
    const r = await handleNodeMaven(new Request(`${BASE}/connect`, { method: "POST", body: new URLSearchParams({ api_key: OWNER_KEY }), headers: { accept: "application/json", origin: ORIGIN } }), {
      ...deps(),
      vault: vaultItems(env.DB, {}),
    });
    expect(text((await main(r)).main)).toContain("The app's vault key is not set");
    expect(nm.calls).toEqual([]);
  });
});

describe("when NodeMaven can be used", () => {
  it("stops every browser until the card is filled: not connected, then no state chosen", async () => {
    expect((await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch })).stop).toEqual({ kind: "not_connected" });
    await post("connect", { api_key: OWNER_KEY });
    expect((await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch })).stop).toEqual({ kind: "no_state" });
    expect(await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 3600, NOW)).toEqual({ stop: { kind: "no_state" } });
    await post("state", { state: "maharashtra" });
    expect((await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch })).stop).toBeUndefined();
  });

  it("stops every browser when the traffic has run out, with Top up as the one action", async () => {
    await connectAndChoose();
    nm.state.account = { ...nm.state.account, traffic_allowed: false, reason_code: "traffic_limit_reached", reason: "Traffic limit reached", balance: { traffic_remaining: 0, updated_at: "2026-12-14T09:50:00Z" } };
    expect((await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch })).stop).toEqual({ kind: "traffic_out" });
    const html = await (await get()).text();
    expect(text(html)).toContain("NodeMaven Browsers stopped");
    expect(text(html)).toContain("NodeMaven traffic ran out: top up.");
    expect(html).toMatch(/<a class="btn primary small ext" href="https:\/\/dashboard\.nodemaven\.com\/"[^>]*>Top up<\/a>/);
    expect(html.match(/class="btn primary/g)).toHaveLength(1);
  });

  it("stops on any other reason the account cannot send traffic, in NodeMaven's own words", async () => {
    await connectAndChoose();
    nm.state.account = { ...nm.state.account, traffic_allowed: false, reason_code: "subscription_expired", reason: "Subscription expired" };
    expect((await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch })).stop).toEqual({ kind: "account_off", reason: "Subscription expired" });
  });

  it("stops when NodeMaven refuses the app's key, offering Connect NodeMaven again", async () => {
    await connectAndChoose();
    nm.keys.clear();
    expect((await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch })).stop).toEqual({ kind: "key_refused" });
    const html = await (await get()).text();
    expect(text(html)).toContain("NodeMaven refused the app's key. Connect NodeMaven again.");
    expect(html).toContain('data-k="reconnect">Connect NodeMaven again</a>');
  });

  it("stops, never falling back, when NodeMaven does not answer", async () => {
    await connectAndChoose();
    nm.state.fail.account = { status: 503, body: { error: { code: "service_unavailable", message: "Service unavailable", retryable: true } } };
    const gate = await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch });
    expect(gate.stop).toEqual({ kind: "no_answer", detail: "Service unavailable" });
    expect(text(await (await get()).text())).toContain("NodeMaven could not be read just now: Service unavailable");
  });
});

describe("each user's own sub-user and session", () => {
  it("makes the user's sub-user at their first session, then reuses it with a new session id each time", async () => {
    await connectAndChoose();
    const d = { db: env.DB, vault: vault(), fetcher: nm.fetch };
    const first = await openSession(d, ownerId, 86_400, NOW);
    if (!("session" in first)) throw new Error(`stopped: ${JSON.stringify(first.stop)}`);
    expect(nm.subUsers.size).toBe(1);
    const sub = [...nm.subUsers.values()][0]!;
    expect(first.session).toMatchObject({ host: "gate.nodemaven.com", port: 8080, password: sub.proxy_password, state: { code: "maharashtra", name: "Maharashtra" }, expiresAt: "2026-12-15T10:00:00.000Z" });
    expect(first.session.username).toBe(`${sub.proxy_username}-country-in-region-maharashtra-sid-${first.session.sid}-ttl-24h-filter-medium-norotate-true`);
    // The sub-user's name says nothing about the user.
    expect(sub.proxy_username).toMatch(/^cos_[a-z0-9]{24}$/);
    expect(sub.proxy_username).not.toContain(ownerId.replace(/-/g, ""));

    const second = await openSession(d, ownerId, 3600, NOW);
    if (!("session" in second)) throw new Error("stopped");
    expect(nm.subUsers.size).toBe(1);
    expect(second.session.sid).not.toBe(first.session.sid);
    // The sub-user's password is in the owner's vault, never in D1 as written.
    expect(JSON.stringify(await dumpEveryTable())).not.toContain(sub.proxy_password);
    expect(nm.calls.filter((c) => c.path === "/sub-users/").every((c) => c.key === [...nm.appKeys.values()][0])).toBe(true);
  });

  it("gives each user their own sub-user, never shared", async () => {
    await connectAndChoose();
    const friend = await userFor("friend-sub");
    const d = { db: env.DB, vault: vault(), fetcher: nm.fetch };
    const a = await openSession(d, ownerId, 600, NOW);
    const b = await openSession(d, friend.id, 600, NOW);
    if (!("session" in a) || !("session" in b)) throw new Error("stopped");
    expect(nm.subUsers.size).toBe(2);
    expect(a.session.username.split("-")[0]).not.toBe(b.session.username.split("-")[0]);
  });

  it("stops when NodeMaven has sub-users switched off for the account, and makes nothing", async () => {
    await connectAndChoose();
    nm.state.subUsersOn = false;
    expect(await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 600, NOW)).toEqual({ stop: { kind: "sub_users_off" } });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM nodemaven_sub_users").first<{ n: number }>())?.n).toBe(0);
  });

  it("refuses a length NodeMaven would not take before making anything", async () => {
    await connectAndChoose();
    await expect(openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 90_000, NOW)).rejects.toThrow();
    expect(nm.subUsers.size).toBe(0);
  });
});

describe("the proxy cost", () => {
  it("shows each user's data this month from their own sub-user, its cost at the price per GB, and the total", async () => {
    await connectAndChoose();
    const d = { db: env.DB, vault: vault(), fetcher: nm.fetch };
    await openSession(d, ownerId, 600, NOW);
    const username = [...nm.subUsers.values()][0]!.proxy_username;
    nm.state.data.set(username, [100_000_000, 0, 200_000_000]);
    const html = await (await get()).text();
    const t = text(html);
    expect(t).toContain("Proxy cost this month $1.50, at $5.00 per GB");
    expect(t).toContain("owner-sub@example.com 300 MB $1.50");
    expect(t).toContain("This month 300 MB $1.50");
    expect(t).toContain("Since 1 Dec, from each user's own NodeMaven sub-user, read at 10:00 UTC. NodeMaven's figures arrive several minutes late.");
    const stats = nm.calls.find((c) => c.path === "/statistics/data/")!;
    expect(stats.query.get("proxy_username")).toBe(username);
    expect(stats.query.get("start")).toBe("01-12-2026");
    expect(stats.query.get("end")).toBe("14-12-2026");
    expect(stats.query.get("timezone")).toBe("UTC");
  });

  it("asks for today alone on the 1st, since a range must end after it starts", async () => {
    await connectAndChoose();
    await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 600, NOW);
    await get("", false, new Date("2026-12-01T08:00:00Z"));
    const stats = nm.calls.filter((c) => c.path === "/statistics/data/").at(-1)!;
    expect(stats.query.get("period")).toBe("today");
    expect(stats.query.has("start")).toBe(false);
  });

  it("says when a user's figure could not be read, and leaves it out of the total", async () => {
    await connectAndChoose();
    await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 600, NOW);
    nm.state.fail.stats = { status: 500, body: { detail: "Statistics unavailable" } };
    const t = text(await (await get()).text());
    expect(t).toContain("owner-sub@example.com couldn't be read: Statistics unavailable");
    expect(t).toContain("$0.00 so far, without the rows that couldn't be read");
  });

  it("says no sitting has gone through NodeMaven yet when no user has a sub-user", async () => {
    await connectAndChoose();
    expect(text(await (await get()).text())).toContain("No sitting or application has gone through NodeMaven yet.");
  });

  it("writes data and money plainly", () => {
    expect(dataText(0)).toBe("0 MB");
    expect(dataText(400_000)).toBe("under 1 MB");
    expect(dataText(612_000_000)).toBe("612 MB");
    expect(dataText(1_240_000_000)).toBe("1.24 GB");
    expect(moneyText(0)).toBe("$0.00");
    expect(moneyText(0.001)).toBe("under $0.01");
    expect(moneyText(1.5)).toBe("$1.50");
  });
});

describe("Disconnect and Connect a different NodeMaven account", () => {
  it("asks first, then revokes the app's key at NodeMaven with that key and forgets it and every sub-user", async () => {
    await connectAndChoose();
    await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 600, NOW);
    const asked = await main(await get("?confirm=disconnect", true));
    expect(text(asked.main)).toContain("Disconnect NodeMaven? The app revokes its key at NodeMaven and deletes it from your vault.");
    const [id, secret] = [...nm.appKeys.entries()][0]!;
    const j = await main(await post("disconnect"));
    expect(text(j.main)).toContain("Disconnected. The app's key is revoked at NodeMaven.");
    expect(text(j.main)).toContain("NodeMaven Not connected");
    expect(j.focus).toBe("key");
    expect(nm.calls.find((c) => c.method === "DELETE" && c.path === `/api-keys/${id}`)?.key).toBe(secret);
    expect(nm.appKeys.size).toBe(0);
    expect(await readLink(env.DB, vault())).toBeUndefined();
    const left = await dumpEveryTable();
    expect(left.nodemaven_connection).toEqual([]);
    expect(left.nodemaven_sub_users).toEqual([]);
    expect(left.vault_items).toEqual([]);
    expect((await readGate({ db: env.DB, vault: vault(), fetcher: nm.fetch })).stop).toEqual({ kind: "not_connected" });
  });

  it("keeps the connection, with the problem, when NodeMaven fails to revoke the key", async () => {
    await connectAndChoose();
    nm.state.fail.revoke = { status: 500, body: { error: { code: "internal_error", message: "Internal error", retryable: true } } };
    const r = await post("disconnect");
    expect(r.status).toBe(400);
    expect(text((await main(r)).main)).toContain("NodeMaven didn't revoke the app's key, so it is still connected. Try again.");
    expect(await readLink(env.DB, vault())).toBeDefined();
  });

  it("forgets a key NodeMaven doesn't know (404), since it is already gone there", async () => {
    await connectAndChoose();
    nm.appKeys.clear();
    const j = await main(await post("disconnect"));
    expect(text(j.main)).toContain("Disconnected. NodeMaven no longer knew the app's key, so there was nothing to revoke.");
    expect(await readLink(env.DB, vault())).toBeUndefined();
  });

  it("forgets a key NodeMaven answers 401 for, since it is already gone there", async () => {
    await connectAndChoose();
    nm.state.fail.revoke = { status: 401, body: { error: { code: "unauthorized", message: "Unauthorized", retryable: false } } };
    const j = await main(await post("disconnect"));
    expect(text(j.main)).toContain("Disconnected. NodeMaven no longer knew the app's key, so there was nothing to revoke.");
    expect(await readLink(env.DB, vault())).toBeUndefined();
  });

  it("forgets a key NodeMaven answers 403 for on the revoke and on a second read, since the key is dead", async () => {
    await connectAndChoose();
    nm.keys.clear();
    const j = await main(await post("disconnect"));
    expect(text(j.main)).toContain("Disconnected. NodeMaven no longer knew the app's key, so there was nothing to revoke.");
    expect(await readLink(env.DB, vault())).toBeUndefined();
    expect(nm.calls.filter((c) => c.method === "GET" && c.path === "/account/").length).toBeGreaterThan(0);
  });

  it("keeps the connection and the key when NodeMaven refuses the revoke (403) for a key it still accepts, saying only that", async () => {
    await connectAndChoose();
    nm.state.fail.revoke = { status: 403, body: { error: { code: "forbidden", message: "Forbidden", retryable: false } } };
    const refused = await post("disconnect");
    expect(refused.status).toBe(400);
    const card = await main(refused);
    const banner = card.main.match(/<div class="banner warn" role="alert">[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(text(banner)).toContain("NodeMaven refused to revoke the app's key, so it is still connected.");
    expect(text(banner)).not.toContain("Delete the key");
    expect(banner).not.toContain("Open NodeMaven");
    expect(banner).toContain("403: Forbidden");
    expect(await readLink(env.DB, vault())).toBeDefined();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM vault_items").first<{ n: number }>())?.n).toBeGreaterThan(0);
  });

  it("connects a different account after a confirm, starting from zero there", async () => {
    await connectAndChoose();
    await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 600, NOW);
    const asked = await main(await get("?confirm=switch", true));
    expect(text(asked.main)).toContain("Connect a different NodeMaven account? The app revokes its key on this account and forgets its sub-users.");
    const j = await main(await post("disconnect", { then: "connect" }));
    expect(text(j.main)).toContain("Disconnected. The app's key is revoked at NodeMaven. Paste the other account's API key.");
    expect(j.focus).toBe("key");
    await connectAndChoose();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM nodemaven_sub_users").first<{ n: number }>())?.n).toBe(0);
  });

  it("connects again when a connection row is left without its key in the vault, clearing what was left", async () => {
    await connectAndChoose();
    await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 600, NOW);
    await vault().remove(ownerId, "nodemaven:app-key");
    expect(await readLink(env.DB, vault())).toBeUndefined();
    const j = await main(await post("connect", { api_key: OWNER_KEY }));
    expect(text(j.main)).not.toContain("already connected");
    expect(await readLink(env.DB, vault())).toBeDefined();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM nodemaven_sub_users").first<{ n: number }>())?.n).toBe(0);
  });

  it("refuses a second Connect while connected", async () => {
    await connectAndChoose();
    const j = await main(await post("connect", { api_key: OWNER_KEY }));
    expect(text(j.main)).toContain("NodeMaven is already connected. Disconnect it first.");
    expect(nm.appKeys.size).toBe(1);
  });
});

describe("every extra key on the account, and Revoke every extra key (AKS-182)", () => {
  // Made up: a key someone else minted from the owner's main key, one that expired, and one revoked earlier.
  const seedOtherKeys = () => {
    nm.subKeys.set("22222222-0000-4000-8000-000000000001", { id: "22222222-0000-4000-8000-000000000001", name: "scraper <b>x</b>", enabled: true, expires_at: null, created_at: "2026-11-02T08:00:00Z" });
    nm.subKeys.set("22222222-0000-4000-8000-000000000002", { id: "22222222-0000-4000-8000-000000000002", name: "old-trial", enabled: true, expires_at: "2026-12-01T00:00:00Z", created_at: "2026-10-05T08:00:00Z" });
    nm.subKeys.set("22222222-0000-4000-8000-000000000003", { id: "22222222-0000-4000-8000-000000000003", name: "gone", enabled: false, expires_at: "2027-01-03T00:00:00Z", created_at: "2026-09-01T08:00:00Z" });
  };

  it("lists every key NodeMaven lists as the card opens, the app's own marked, each made, expiry and revoked or not, never a secret", async () => {
    await connectAndChoose();
    seedOtherKeys();
    nm.calls.length = 0;
    const html = await (await get()).text();
    const t = text(html);
    expect(t).toContain("Extra keys Made from your main key. NodeMaven's dashboard doesn't list them.");
    expect(t).toContain("gone Revoked Made 1 Sep 2026 · expires 3 Jan 2027");
    expect(t).toContain("old-trial Expired Made 5 Oct 2026 · expired 1 Dec 2026");
    // NodeMaven's names are escaped.
    expect(t).toContain("scraper &lt;b&gt;x&lt;/b&gt; Active Made 2 Nov 2026 · never expires");
    expect(t).toContain("chief-of-staff This app's key Active Made 30 Nov 2026 · never expires");
    expect(html.match(/This app's key/g)).toHaveLength(1);
    // One read, with the app's key.
    const reads = nm.calls.filter((c) => c.path === "/api-keys");
    expect(reads).toEqual([{ method: "GET", path: "/api-keys", query: expect.anything(), key: [...nm.appKeys.values()][0] }]);
    for (const secret of nm.appKeys.values()) expect(html).not.toContain(secret);
  });

  it("says in place when the list couldn't be read, with Try again, and shows the rest of the card", async () => {
    await connectAndChoose();
    nm.state.fail.listKeys = { status: 500, body: { error: { code: "internal_error", message: "Internal error", retryable: true } } };
    const html = await (await get()).text();
    const t = text(html);
    expect(t).toContain("NodeMaven's list of keys couldn't be read: Internal error Try again");
    expect(html).toContain('data-k="keys-again"');
    expect(t).toContain("Traffic left 612 MB");
    expect(t).toContain("Revoke every extra key");
  });

  it("states that Regenerate leaves these keys working, as the owner's sandbox test found", async () => {
    await connectAndChoose();
    expect(text(await (await get()).text())).toContain("Regenerating your main key in NodeMaven doesn't revoke these (tested 1 Dec 2026). After a leak, revoke them all here.");
  });

  it("asks first, naming the consequence, then revokes every key with the app's key and forgets the app's as Disconnect does; connecting again works", async () => {
    await connectAndChoose();
    seedOtherKeys();
    await openSession({ db: env.DB, vault: vault(), fetcher: nm.fetch }, ownerId, 600, NOW);
    const asked = await main(await get("?confirm=revoke-all", true));
    expect(text(asked.main)).toContain(
      "Revoke every extra key? Every key made from your main key stops at once, the app's own included. The app's NodeMaven connection ends: no LinkedIn or portal browser starts until you connect again with your main key.",
    );
    const appKey = [...nm.appKeys.values()][0]!;
    const j = await main(await post("revoke-all"));
    expect(text(j.main)).toContain("Every extra key on your NodeMaven account is revoked, the app's included (3 keys). Paste your main API key to connect again.");
    expect(text(j.main)).toContain("NodeMaven Not connected");
    expect(j.focus).toBe("key");
    expect(nm.calls.filter((c) => c.path === "/api-keys/revoke-all")).toEqual([{ method: "POST", path: "/api-keys/revoke-all", query: expect.anything(), key: appKey }]);
    expect([...nm.subKeys.values()].every((k) => !k.enabled)).toBe(true);
    const left = await dumpEveryTable();
    expect(left.nodemaven_connection).toEqual([]);
    expect(left.nodemaven_sub_users).toEqual([]);
    expect(left.vault_items).toEqual([]);
    await connectAndChoose();
    expect(await readLink(env.DB, vault())).toBeDefined();
  });

  it("asks for the owner's main key when NodeMaven refuses the app's, uses it for that one call and keeps nothing", async () => {
    await connectAndChoose();
    nm.state.revokeAllMainKeyOnly = true;
    const refused = await post("revoke-all");
    expect(refused.status).toBe(400);
    const ask = await main(refused);
    expect(ask.focus).toBe("owner-key");
    expect(text(ask.main)).toContain("NodeMaven refused the app's key for this, so no key was revoked. Paste your main API key to revoke them with it.");
    expect(text(ask.main)).toContain("Revoke them with your main key. It is used for this one call and not kept.");
    expect(ask.main).toMatch(/<input id="nm-owner-key" name="owner_key" type="password" autocomplete="off"/);
    expect(await readLink(env.DB, vault())).toBeDefined();

    const j = await main(await post("revoke-all", { owner_key: ` ${OWNER_KEY} ` }));
    expect(text(j.main)).toContain("Every extra key on your NodeMaven account is revoked, the app's included (1 key).");
    expect(nm.calls.filter((c) => c.key === OWNER_KEY && c.path === "/api-keys/revoke-all")).toHaveLength(1);
    expect(j.main).not.toContain(OWNER_KEY);
    expect(JSON.stringify(await dumpEveryTable())).not.toContain(OWNER_KEY);
    expect(await readLink(env.DB, vault())).toBeUndefined();
  });

  it("keeps asking for the main key, never echoing it, when NodeMaven doesn't accept the pasted one", async () => {
    await connectAndChoose();
    nm.state.revokeAllMainKeyOnly = true;
    const r = await post("revoke-all", { owner_key: "notthekey0000example" });
    expect(r.status).toBe(400);
    const j = await main(r);
    expect(text(j.main)).toContain("NodeMaven didn't accept that API key, so no key was revoked.");
    expect(j.main).not.toContain("notthekey0000example");
    expect(j.main).toContain('data-k="owner-key"');
    expect(await readLink(env.DB, vault())).toBeDefined();
  });

  it("stays connected, saying so, when NodeMaven answers but still accepts the app's key", async () => {
    await connectAndChoose();
    nm.state.fail.revokeAll = { status: 200, body: { revoked: 0 } };
    const r = await post("revoke-all");
    expect(r.status).toBe(400);
    expect(text((await main(r)).main)).toContain("NodeMaven said it revoked every extra key but still accepts the app's key, so the app stays connected. Try again.");
    expect(await readLink(env.DB, vault())).toBeDefined();
  });

  it("stays connected, saying so, when the check of the app's key afterwards gets no clear answer", async () => {
    await connectAndChoose();
    nm.state.fail.revokeAll = { status: 200, body: { revoked: 0 } };
    nm.state.fail.account = { status: 502, body: { error: { code: "bad_gateway", message: "Bad gateway", retryable: true } } };
    const r = await post("revoke-all");
    expect(r.status).toBe(400);
    expect(text((await main(r)).main)).toContain("NodeMaven didn't confirm the app's key is revoked, so the app stays connected. Try again.");
    expect(await readLink(env.DB, vault())).toBeDefined();
  });
});

describe("the page without its script, and its script", () => {
  it("posts and redirects back, showing a problem once", async () => {
    const r = await post("connect", { api_key: "" }, false);
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe(BASE);
    const first = await (await get()).text();
    expect(text(first)).toContain("Paste your NodeMaven API key.");
    const again = await (await get()).text();
    expect(text(again)).not.toContain("Paste your NodeMaven API key.");
  });

  it("refuses a form posted from another site", async () => {
    const r = await handle(new Request(`${BASE}/disconnect`, { method: "POST", body: new URLSearchParams(), headers: { origin: "https://elsewhere.example" } }));
    expect(r.status).toBe(403);
  });

  it("sends a view link in place, asking for JSON, with no reload or change of address", async () => {
    await connectAndChoose();
    const html = await (await get()).text();
    const sent: Sent = [];
    const listeners: Record<string, (e: unknown) => void> = {};
    const link = { href: `${BASE}?change=state`, matches: () => false, tagName: "A", setAttribute() {}, removeAttribute() {} };
    const screen = { contains: () => true, querySelector: () => null, innerHTML: "" };
    const document = { getElementById: () => screen, addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] = fn) };
    runScript(pageScripts(html), document, BASE, sent, { window: { fetch: () => {} } });
    let prevented = false;
    listeners.click!({ target: { closest: () => link }, preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
    expect(sent).toEqual([`fetch ${BASE}?change=state`]);
  });
});

describe("NodeMaven's error bodies", () => {
  it("reads each documented shape's message", () => {
    expect(readRefusal(409, { error: { code: "sub_keys_limit_reached", message: "Sub-keys limit reached", retryable: false } })).toEqual({ status: 409, code: "sub_keys_limit_reached", message: "Sub-keys limit reached" });
    expect(readRefusal(400, { errors: "You don't have permission to create sub users" }).message).toBe("You don't have permission to create sub users");
    expect(readRefusal(400, { errors: { proxy_username: ["Username already exists"], proxy_password: [] } }).message).toBe("Username already exists");
    expect(readRefusal(404, { detail: "Not found." }).message).toBe("Not found.");
    expect(readRefusal(400, { error: "Invalid period" }).message).toBe("Invalid period");
    expect(readRefusal(502, undefined).message).toBe("HTTP 502");
  });
});
