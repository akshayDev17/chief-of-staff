// Cloudflare's own Containers usage beside the owner-cost meter on Admin ·
// Users (design-v3 11.5; src/meter/cloudflare-usage.ts): the read-only
// query, the answer's sums in Cloudflare's price units, the stored read and
// its ten-minute refresh, the short note when a read fails, and that the
// Analytics token is never rendered, logged, stored or returned by a route.
//
// Cloudflare's answer is the saved real response shape in
// test/fixtures/cloudflare-containers-usage.docs-example.json: the example
// response on Cloudflare's own docs page, not a read of this account. No
// test calls Cloudflare.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { clearAccessKeyCache } from "../src/access";
import { handleAdminUsers } from "../src/meter/admin-users-page";
import {
  CLOUDFLARE_GRAPHQL_URL,
  cloudflareDiskGBHours,
  cloudflareMemoryGiBHours,
  cloudflareUsageForPage,
  cloudflareVcpuMinutes,
  parseUsageAnswer,
  readCloudflareUsage,
  usageQuery,
  USAGE_TTL_MS,
  type CloudflareUsage,
} from "../src/meter/cloudflare-usage";
import { CLOUDFLARE_PRICES, containerUse } from "../src/meter/prices";
import { meterMoney, units } from "../src/meter/readout";
import {
  ADD_MODEL_PATH,
  ADMIN_USERS_PATH,
  BASE_PATH,
  BUDGETS_PATH,
  HEALTH_PATH,
  PLATFORM_USAGE_PATH,
  PRICE_TABLE_PATH,
  PROVIDERS_PATH,
  REPLY_CONTROL_PATH,
  STORAGE_CHECK_PATH,
  TASK_MODELS_PATH,
  USAGE_PATH,
} from "../src/paths";
import docsExample from "./fixtures/cloudflare-containers-usage.docs-example.json";
import { ENV, generateKey, signToken, TEAM_DOMAIN, type TestKey } from "./access-fixture";
import { userFor } from "./test-plugin";

// Made up, shaped like a Cloudflare API token, and searched for everywhere.
const TOKEN = "cfat_TEST-analytics-token-0123456789abcdefghijklmnopqrstu";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const NOW = new Date("2026-11-20T12:00:00Z");
const HOUR = 3_600_000;

// The docs example's two days, summed.
const DOCS_SUMS = { memoryByteSeconds: 2 * 22118400000000, cpuSeconds: 3742.18 + 3955.02, diskByteSeconds: 2 * 172800000000000 };

interface Sent {
  url: string;
  init: RequestInit;
}

// A fetch that answers as Cloudflare's GraphQL API, recording what it is sent.
function cloudflare(answer: () => Response | Promise<Response>): { fetcher: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), init: init ?? {} });
    return answer();
  }) as typeof fetch;
  return { fetcher, sent };
}

const docsAnswer = () => Response.json(docsExample.response);

const storedRows = () => env.DB.prepare("SELECT * FROM cloudflare_usage_reads ORDER BY month").all<Record<string, unknown>>().then((r) => r.results);

// Each test starts with no stored read and no container run.
beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("DELETE FROM cloudflare_usage_reads"), env.DB.prepare("DELETE FROM container_runs")]);
});

describe("the query", () => {
  it("is one read-only query of the billing dataset, by UTC day from the month's 1st to today", () => {
    const q = usageQuery("2026-11", "2026-11-20");
    expect(q.startsWith("query ContainersUsage(")).toBe(true);
    expect(q).not.toMatch(/mutation|subscription/i);
    expect(q).toContain("containersUsageAdaptiveGroups(");
    expect(q).toContain('date_geq: "2026-11-01", date_leq: "2026-11-20"');
    expect(q).toContain("sum { cpuTimeSec allocatedMemory allocatedDisk }");
    expect(q).toContain("accounts(filter: {accountTag: $accountTag})");
  });

  it("is sent once, to the GraphQL endpoint, with the token only in its Authorization header and the account as a variable", async () => {
    const cf = cloudflare(docsAnswer);
    const read = await readCloudflareUsage({ token: TOKEN, accountId: ACCOUNT, fetcher: cf.fetcher, now: NOW });
    expect(read.ok).toBe(true);
    expect(cf.sent).toHaveLength(1);
    const [{ url, init }] = cf.sent;
    expect(url).toBe(CLOUDFLARE_GRAPHQL_URL);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({ query: usageQuery("2026-11", "2026-11-20"), variables: { accountTag: ACCOUNT } });
    expect(String(init.body)).not.toContain(TOKEN);
    expect(url).not.toContain(TOKEN);
  });

  it("is not sent without the token or a well-formed account id", async () => {
    for (const [token, accountId] of [[undefined, ACCOUNT], ["", ACCOUNT], ["  ", ACCOUNT], [TOKEN, undefined], [TOKEN, ""], [TOKEN, "not-an-account"]]) {
      const cf = cloudflare(docsAnswer);
      expect(await readCloudflareUsage({ token, accountId, fetcher: cf.fetcher, now: NOW })).toEqual({ ok: false, failure: "not-set" });
      expect(cf.sent).toHaveLength(0);
    }
  });
});

describe("Cloudflare's answer", () => {
  it("sums the saved docs response's days, in Cloudflare's price units", () => {
    const read = parseUsageAnswer(docsExample.response, "2026-04", "2026-04-21");
    expect(read).toEqual({ ok: true, usage: { month: "2026-04", throughDay: "2026-04-21", ...DOCS_SUMS } });
    const u = (read as { usage: CloudflareUsage }).usage;
    expect(cloudflareMemoryGiBHours(u)).toBeCloseTo(DOCS_SUMS.memoryByteSeconds / 2 ** 30 / 3600, 9);
    expect(cloudflareVcpuMinutes(u)).toBeCloseTo(7697.2 / 60, 9);
    expect(cloudflareDiskGBHours(u)).toBeCloseTo(96, 9);
  });

  it("is nothing used when the month has no group, or a sum is null", () => {
    const empty = { data: { viewer: { accounts: [{ containersUsageAdaptiveGroups: [] }] } }, errors: null };
    expect(parseUsageAnswer(empty, "2026-11", "2026-11-20")).toEqual({ ok: true, usage: { month: "2026-11", throughDay: "2026-11-20", memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0 } });
    const nulls = { data: { viewer: { accounts: [{ containersUsageAdaptiveGroups: [{ dimensions: { date: "2026-11-01" }, sum: { cpuTimeSec: null, allocatedMemory: 10, allocatedDisk: null } }] }] } } };
    expect(parseUsageAnswer(nulls, "2026-11", "2026-11-20")).toMatchObject({ ok: true, usage: { memoryByteSeconds: 10, cpuSeconds: 0, diskByteSeconds: 0 } });
  });

  it("is a short failure code for each way a read fails, never what Cloudflare or the runtime said", async () => {
    const graphqlError = { data: null, errors: [{ message: `not authorized for ${TOKEN}`, path: ["viewer"], extensions: { code: "authz" } }] };
    const cases: [string, () => Response | Promise<Response>, string][] = [
      ["401", () => new Response(`bad token ${TOKEN}`, { status: 401 }), "refused"],
      ["403", () => new Response("forbidden", { status: 403 }), "refused"],
      ["429", () => new Response("slow down", { status: 429 }), "rate-limited"],
      ["500", () => new Response("oops", { status: 500 }), "error"],
      ["a GraphQL error", () => Response.json(graphqlError), "error"],
      ["not JSON", () => new Response("<html>", { status: 200 }), "shape"],
      ["no account", () => Response.json({ data: { viewer: { accounts: [] } } }), "shape"],
      ["a sum that is not a number", () => Response.json({ data: { viewer: { accounts: [{ containersUsageAdaptiveGroups: [{ sum: { cpuTimeSec: "1", allocatedMemory: 1, allocatedDisk: 1 } }] }] } } }), "shape"],
      ["no answer in time", () => Promise.reject(Object.assign(new Error(`timed out sending ${TOKEN}`), { name: "TimeoutError" })), "timeout"],
      ["no connection", () => Promise.reject(new TypeError(`fetch failed with ${TOKEN}`)), "unreachable"],
    ];
    for (const [name, answer, failure] of cases) {
      const read = await readCloudflareUsage({ token: TOKEN, accountId: ACCOUNT, fetcher: cloudflare(answer).fetcher, now: NOW });
      expect(read, name).toEqual({ ok: false, failure });
    }
  });
});

describe("the stored read", () => {
  it("reads Cloudflare on the first view, then not again for ten minutes, then once more", async () => {
    const cf = cloudflare(docsAnswer);
    const deps = { db: env.DB, token: TOKEN, accountId: ACCOUNT, fetcher: cf.fetcher };
    const first = await cloudflareUsageForPage({ ...deps, now: NOW });
    expect(first).toEqual({ usage: { month: "2026-11", throughDay: "2026-11-20", ...DOCS_SUMS }, readAt: NOW.toISOString() });
    expect(cf.sent).toHaveLength(1);
    for (const later of [1, 60_000, USAGE_TTL_MS - 1]) {
      expect(await cloudflareUsageForPage({ ...deps, now: new Date(NOW.getTime() + later) })).toEqual(first);
    }
    expect(cf.sent).toHaveLength(1);
    const after = new Date(NOW.getTime() + USAGE_TTL_MS);
    expect((await cloudflareUsageForPage({ ...deps, now: after })).readAt).toBe(after.toISOString());
    expect(cf.sent).toHaveLength(2);
    expect(await storedRows()).toHaveLength(1);
  });

  it("keeps the month's last good figures when a read fails, with the failure, and tries again only after ten minutes", async () => {
    let answer: () => Response = docsAnswer;
    const cf = cloudflare(() => answer());
    const deps = { db: env.DB, token: TOKEN, accountId: ACCOUNT, fetcher: cf.fetcher };
    await cloudflareUsageForPage({ ...deps, now: NOW });
    answer = () => new Response("down", { status: 503 });
    const later = new Date(NOW.getTime() + USAGE_TTL_MS);
    const failed = await cloudflareUsageForPage({ ...deps, now: later });
    expect(failed).toEqual({ usage: { month: "2026-11", throughDay: "2026-11-20", ...DOCS_SUMS }, readAt: NOW.toISOString(), failure: "error" });
    expect(await cloudflareUsageForPage({ ...deps, now: new Date(later.getTime() + 1000) })).toEqual(failed);
    expect(cf.sent).toHaveLength(2);
    answer = docsAnswer;
    const back = new Date(later.getTime() + USAGE_TTL_MS);
    expect(await cloudflareUsageForPage({ ...deps, now: back })).toEqual({ usage: { month: "2026-11", throughDay: "2026-11-20", ...DOCS_SUMS }, readAt: back.toISOString() });
  });

  it("starts each month with its own read, never last month's figures", async () => {
    const cf = cloudflare(docsAnswer);
    const deps = { db: env.DB, token: TOKEN, accountId: ACCOUNT, fetcher: cf.fetcher };
    await cloudflareUsageForPage({ ...deps, now: new Date("2026-10-31T23:58:00Z") });
    const november = await cloudflareUsageForPage({ ...deps, now: new Date("2026-11-01T00:01:00Z") });
    expect(november.usage?.month).toBe("2026-11");
    expect(cf.sent).toHaveLength(2);
    expect((await storedRows()).map((r) => r.month)).toEqual(["2026-10", "2026-11"]);
  });

  it("reads and stores nothing without the token", async () => {
    const cf = cloudflare(docsAnswer);
    expect(await cloudflareUsageForPage({ db: env.DB, token: undefined, accountId: ACCOUNT, fetcher: cf.fetcher, now: NOW })).toEqual({ failure: "not-set" });
    expect(cf.sent).toHaveLength(0);
    expect(await storedRows()).toHaveLength(0);
  });
});

describe("Admin · Users beside Cloudflare's figures", () => {
  let owner: string;
  beforeEach(async () => {
    owner = (await userFor("owner-sub")).id;
    // Two hours of basic this month.
    await env.DB.prepare("INSERT INTO container_runs (user_id, run_id, size, started_at, ended_at) VALUES (?, ?, 'basic', '2026-11-19T09:00:00Z', '2026-11-19T11:00:00Z')").bind(owner, crypto.randomUUID()).run();
  });

  const page = (fetcher: typeof fetch, now = NOW) =>
    handleAdminUsers({ db: env.DB, viewerId: owner, now, cloudflare: { token: TOKEN, accountId: ACCOUNT, fetcher } }).then((r) => r.text());

  it("shows the meter's total, Cloudflare's figures and the gap, per resource and in dollars", async () => {
    const html = await page(cloudflare(docsAnswer).fetcher);
    const meter = containerUse("basic", 2 * HOUR)!;
    const cfMemory = DOCS_SUMS.memoryByteSeconds / 2 ** 30 / 3600;
    const cfCpu = DOCS_SUMS.cpuSeconds / 60;
    const cfDisk = DOCS_SUMS.diskByteSeconds / 1e9 / 3600;
    const { usdPerGiBSecond, usdPerVcpuSecond, usdPerGBSecond } = CLOUDFLARE_PRICES.rates;
    const cfUsd = cfMemory * 3600 * usdPerGiBSecond + DOCS_SUMS.cpuSeconds * usdPerVcpuSecond + cfDisk * 3600 * usdPerGBSecond;
    expect(html).toContain("Beside Cloudflare's figures");
    expect(html).toContain("for the whole Cloudflare account, 1 November to 20 November (UTC days), read at 12:00 UTC.");
    const row = (what: string, unit: string, m: string, c: string, g: string) =>
      `<tr><th scope="row">${what}<span class="u-sub${unit.includes(" ") ? "" : " unit"}">${unit}</span></th><td class="num">${m}</td><td class="num">${c}</td><td class="num">${g}</td></tr>`;
    expect(html).toContain(row("Memory", "GiB-hours", units(2), units(cfMemory), `−${units(cfMemory - 2)}`));
    expect(html).toContain(row("CPU", "vCPU-minutes", units(30), units(cfCpu), `−${units(cfCpu - 30)}`));
    expect(html).toContain(row("Disk", "GB-hours", units(8), units(cfDisk), `−${units(cfDisk - 8)}`));
    expect(html).toContain(row("Cost", "at Cloudflare's prices", meterMoney(meter.usd), meterMoney(cfUsd), `−${meterMoney(cfUsd - meter.usd)}`));
    expect(html).not.toContain("could not be read");
  });

  it("is a short note, never an error page, when Cloudflare's figures could not be read", async () => {
    for (const [answer, text] of [
      [() => new Response("no", { status: 403 }), "Cloudflare refused the Analytics token"],
      [() => Promise.reject(new TypeError("fetch failed")), "Cloudflare could not be reached"],
    ] as const) {
      await env.DB.exec("DELETE FROM cloudflare_usage_reads");
      const html = await page(cloudflare(answer).fetcher);
      expect(html).toContain(`Cloudflare's figures could not be read: ${text}. Compare the total above with the Containers usage on the Cloudflare dashboard.`);
      expect(html).toContain("Owner-cost meter, per account");
    }
    // A token taken away hides even a read stored while it was set.
    const unset = await handleAdminUsers({ db: env.DB, viewerId: owner, now: NOW, cloudflare: { token: undefined, accountId: ACCOUNT, fetcher: cloudflare(docsAnswer).fetcher } }).then((r) => r.text());
    expect(unset).toContain("Cloudflare's figures could not be read: the Analytics token or the account id is not set on the Worker.");
  });

  it("shows the last good figures with when they were read when the latest read failed", async () => {
    await page(cloudflare(docsAnswer).fetcher);
    const html = await page(cloudflare(() => new Response("busy", { status: 429 })).fetcher, new Date(NOW.getTime() + USAGE_TTL_MS + 60_000));
    expect(html).toContain("read at 12:00 UTC. The latest read failed: Cloudflare asked to slow down.");
    expect(html).toContain('<th scope="row">Memory<span class="u-sub unit">GiB-hours</span></th>');
  });
});

describe("the Analytics token", () => {
  const APP_ORIGIN = "https://cos.example.com";
  let accessKey: TestKey;
  let logged: string[];
  beforeAll(async () => {
    accessKey = await generateKey("kid-cf-usage");
  });
  beforeEach(() => {
    clearAccessKeyCache();
    logged = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")));
    }
  });
  afterEach(() => vi.restoreAllMocks());

  // Every outside fetch: the Access certs, and Cloudflare's API answering
  // with `answer`; anything else is refused.
  const serve = (answer: () => Response | Promise<Response>) => {
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${TEAM_DOMAIN}/cdn-cgi/access/certs`) return Response.json({ keys: [accessKey.jwk] });
      sent.push(url);
      if (url === CLOUDFLARE_GRAPHQL_URL) return answer();
      return new Response("unexpected fetch", { status: 599 });
    });
    return sent;
  };
  const send = async (path: string) =>
    worker.fetch(new Request(`${APP_ORIGIN}${path}`, { headers: { "cf-access-jwt-assertion": await signToken(accessKey) } }), { ...env, ...ENV, APP_ORIGIN, CF_ANALYTICS_TOKEN: TOKEN, CF_ACCOUNT_ID: ACCOUNT });
  const text = async (r: Response) => `${[...r.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await r.text()}`;

  it("is never rendered, logged or stored, whatever Cloudflare answers, even an answer that echoes it", async () => {
    const answers: (() => Response | Promise<Response>)[] = [
      docsAnswer,
      () => Response.json({ data: null, errors: [{ message: `token ${TOKEN} is not allowed` }] }),
      () => new Response(`Authorization: Bearer ${TOKEN}`, { status: 401 }),
      () => Promise.reject(new Error(`request with ${TOKEN} failed`)),
    ];
    for (const answer of answers) {
      await env.DB.exec("DELETE FROM cloudflare_usage_reads");
      const sent = serve(answer);
      const response = await send(ADMIN_USERS_PATH);
      expect(response.status).toBe(200);
      expect(sent).toEqual([CLOUDFLARE_GRAPHQL_URL]);
      expect(await text(response)).not.toContain(TOKEN);
      expect(JSON.stringify(await storedRows())).not.toContain(TOKEN);
      vi.mocked(globalThis.fetch).mockRestore();
    }
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  it("reads Cloudflare once for several views of the page", async () => {
    const sent = serve(docsAnswer);
    for (let i = 0; i < 3; i++) expect((await send(ADMIN_USERS_PATH)).status).toBe(200);
    expect(sent).toEqual([CLOUDFLARE_GRAPHQL_URL]);
  });

  it("is returned by no route", async () => {
    serve(docsAnswer);
    const paths = [BASE_PATH, HEALTH_PATH, PROVIDERS_PATH, BUDGETS_PATH, ADD_MODEL_PATH, TASK_MODELS_PATH, USAGE_PATH, PLATFORM_USAGE_PATH, ADMIN_USERS_PATH, PRICE_TABLE_PATH, REPLY_CONTROL_PATH, STORAGE_CHECK_PATH, `${BASE_PATH}/no-such-page`];
    for (const path of paths) {
      let seen: string;
      try {
        seen = await text(await send(path));
      } catch (e) {
        seen = e instanceof Error ? `${e.message} ${e.stack}` : String(e);
      }
      expect(seen, path).not.toContain(TOKEN);
    }
    expect(logged.join("\n")).not.toContain(TOKEN);
  });
});
