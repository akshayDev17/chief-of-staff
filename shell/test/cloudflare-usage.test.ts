// Cloudflare's own Containers usage beside the owner-cost meter on Admin ·
// Users (design-v3 11.5; src/meter/cloudflare-usage.ts): the read-only
// query, the answer's sums in Cloudflare's price units, one live read per
// view that writes nothing, the short note when a read fails, and that the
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
  cloudflareVcpuMinutes,
  parseUsageAnswer,
  readCloudflareUsage,
  usageQuery,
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

// Every row of every table in D1, to show a view wrote nothing.
async function everyRow(): Promise<Record<string, unknown[]>> {
  const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name").all<{ name: string }>();
  const rows: Record<string, unknown[]> = {};
  for (const { name } of tables.results) rows[name] = (await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results;
  return rows;
}

// Each test starts with no container run.
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM container_runs").run();
});

describe("the query", () => {
  it("is one read-only query of the billing dataset, by UTC day from the month's 1st to today", () => {
    const q = usageQuery("2026-11", "2026-11-20");
    expect(q.startsWith("query ContainersUsage(")).toBe(true);
    expect(q).not.toMatch(/mutation|subscription/i);
    expect(q).toContain("containersUsageAdaptiveGroups(");
    expect(q).toContain("dimensions { date applicationId }");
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
    // The docs' example is grouped by date only, so it names no application.
    expect(read).toEqual({ ok: true, usage: { month: "2026-04", throughDay: "2026-04-21", ...DOCS_SUMS, byApplication: { "": DOCS_SUMS } } });
    const u = (read as { usage: CloudflareUsage }).usage;
    expect(cloudflareMemoryGiBHours(u)).toBeCloseTo(DOCS_SUMS.memoryByteSeconds / 2 ** 30 / 3600, 9);
    expect(cloudflareVcpuMinutes(u)).toBeCloseTo(7697.2 / 60, 9);
    expect(cloudflareDiskGBHours(u)).toBeCloseTo(96, 9);
  });

  it("is nothing used when the month has no group, or a sum is null", () => {
    const empty = { data: { viewer: { accounts: [{ containersUsageAdaptiveGroups: [] }] } }, errors: null };
    expect(parseUsageAnswer(empty, "2026-11", "2026-11-20")).toEqual({ ok: true, usage: { month: "2026-11", throughDay: "2026-11-20", memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0, byApplication: {} } });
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

describe("Admin · Users beside Cloudflare's figures", () => {
  let owner: string;
  beforeEach(async () => {
    owner = (await userFor("owner-sub")).id;
    // Two hours of basic this month.
    await env.DB.prepare("INSERT INTO container_runs (user_id, run_id, size, started_at, ended_at) VALUES (?, ?, 'basic', '2026-11-19T09:00:00Z', '2026-11-19T11:00:00Z')").bind(owner, crypto.randomUUID()).run();
  });

  const page = (fetcher: typeof fetch, now = NOW, applications?: string) =>
    handleAdminUsers({ db: env.DB, viewerId: owner, now, cloudflare: { token: TOKEN, accountId: ACCOUNT, fetcher }, applications }).then((r) => r.text());

  it("shows the meter's total, Cloudflare's figures and the gap, per resource and in dollars", async () => {
    const html = await page(cloudflare(docsAnswer).fetcher);
    const meter = containerUse("basic", 2 * HOUR)!;
    const cfMemory = DOCS_SUMS.memoryByteSeconds / 2 ** 30 / 3600;
    const cfCpu = DOCS_SUMS.cpuSeconds / 60;
    const cfDisk = DOCS_SUMS.diskByteSeconds / 1e9 / 3600;
    const { usdPerGiBSecond, usdPerVcpuSecond, usdPerGBSecond } = CLOUDFLARE_PRICES.rates;
    const cfUsd = cfMemory * 3600 * usdPerGiBSecond + DOCS_SUMS.cpuSeconds * usdPerVcpuSecond + cfDisk * 3600 * usdPerGBSecond;
    expect(html).toContain("Beside Cloudflare's figures");
    expect(html).toContain("for the whole Cloudflare account, 1 November to 20 November (UTC days).");
    const row = (what: string, unit: string, m: string, c: string, g: string) =>
      `<tr><th scope="row">${what}<span class="u-sub${unit.includes(" ") ? "" : " unit"}">${unit}</span></th><td class="num">${m}</td><td class="num">${c}</td><td class="num">${g}</td></tr>`;
    expect(html).toContain(row("Memory", "GiB-hours", units(2), units(cfMemory), `−${units(cfMemory - 2)}`));
    expect(html).toContain(row("CPU", "vCPU-minutes", units(30), units(cfCpu), `−${units(cfCpu - 30)}`));
    expect(html).toContain(row("Disk", "GB-hours", units(8), units(cfDisk), `−${units(cfDisk - 8)}`));
    expect(html).toContain(row("Cost", "at Cloudflare's prices", meterMoney(meter.usd), meterMoney(cfUsd), `−${meterMoney(cfUsd - meter.usd)}`));
    expect(html).not.toContain("could not be read");
  });

  // The docs' response shape, grouped by application too: one day each of
  // this app's containers, the sandbox's, and another app's.
  const byApp = (id: string, memory: number, cpu: number, disk: number) => ({ dimensions: { date: "2026-11-19", applicationId: id }, sum: { allocatedMemory: memory, cpuTimeSec: cpu, allocatedDisk: disk } });
  const threeApps = () =>
    Response.json({
      data: { viewer: { accounts: [{ containersUsageAdaptiveGroups: [byApp("app-real", 2 * 2 ** 30 * 3600, 1800, 8e9 * 3600), byApp("app-sandbox", 2 ** 30 * 3600, 60, 4e9 * 3600), byApp("app-other", 2 ** 30 * 3600, 0, 0)] }] } },
      errors: null,
    });

  it("sets the meter beside this app's own containers, and the sandbox's and other apps' on their own lines", async () => {
    const html = await page(cloudflare(threeApps).fetcher, NOW, "app-real=this,app-sandbox=sandbox");
    expect(html).toContain("Cloudflare's Containers usage for this app's own containers, 1 November to 20 November (UTC days).");
    // Two hours of basic in the meter; Cloudflare's for this app alone is the same memory and disk.
    expect(html).toContain(`<tr><th scope="row">Memory<span class="u-sub unit">GiB-hours</span></th><td class="num">${units(2)}</td><td class="num">${units(2)}</td><td class="num">about 0</td></tr>`);
    const { usdPerGiBSecond, usdPerVcpuSecond, usdPerGBSecond } = CLOUDFLARE_PRICES.rates;
    const sandboxUsd = 3600 * usdPerGiBSecond + 60 * usdPerVcpuSecond + 4 * 3600 * usdPerGBSecond;
    expect(html).toContain(`<tr><th scope="row">Sandbox<span class="u-sub">${units(1)} GiB-hours · ${units(1)} vCPU-minutes · ${units(4)} GB-hours</span></th><td class="num">${meterMoney(sandboxUsd)}</td></tr>`);
    expect(html).toContain(`<tr><th scope="row">Other apps on the account<span class="u-sub">${units(1)} GiB-hours · ${units(0)} vCPU-minutes · ${units(0)} GB-hours</span>`);
    expect(html).not.toContain("not told which of the account's containers");
  });

  it("always shows the sandbox's line, $0 included", async () => {
    const realOnly = () => Response.json({ data: { viewer: { accounts: [{ containersUsageAdaptiveGroups: [byApp("app-real", 2 ** 30 * 3600, 60, 4e9 * 3600)] }] } }, errors: null });
    const real = await page(cloudflare(realOnly).fetcher, NOW, "app-real=this");
    expect(real).toContain(`<tr><th scope="row">Sandbox<span class="u-sub">${units(0)} GiB-hours · ${units(0)} vCPU-minutes · ${units(0)} GB-hours</span></th><td class="num">${meterMoney(0)}</td></tr>`);
    expect(real).not.toContain("Other apps on the account");
  });

  // The two forms the real account writes one id in (2026-11-30). The ids in
  // CONTAINER_APPLICATIONS are as `wrangler containers list` gives them, which
  // the release's map is read from: 32 lowercase hex digits. The applicationIds
  // in the usage answer are as the Analytics API gives them: the same digits
  // as a dashed lowercase UUID.
  it("matches the release's ids to Cloudflare's dashed applicationIds, so each app's usage is on its own line", async () => {
    const realForms = () =>
      Response.json({
        data: {
          viewer: {
            accounts: [
              {
                containersUsageAdaptiveGroups: [
                  byApp("5046c125-7095-454a-bda7-aff5d6db2cfa", 2 * 2 ** 30 * 3600, 1800, 8e9 * 3600),
                  byApp("c47be55e-c38f-44f9-a2b4-2cb863c2cd57", 2 ** 30 * 3600, 60, 4e9 * 3600),
                ],
              },
            ],
          },
        },
        errors: null,
      });
    const html = await page(cloudflare(realForms).fetcher, NOW, "c47be55ec38f44f9a2b42cb863c2cd57=sandbox,5046c1257095454abda7aff5d6db2cfa=this");
    expect(html).toContain(`<tr><th scope="row">Memory<span class="u-sub unit">GiB-hours</span></th><td class="num">${units(2)}</td><td class="num">${units(2)}</td><td class="num">about 0</td></tr>`);
    const { usdPerGiBSecond, usdPerVcpuSecond, usdPerGBSecond } = CLOUDFLARE_PRICES.rates;
    const sandboxUsd = 3600 * usdPerGiBSecond + 60 * usdPerVcpuSecond + 4 * 3600 * usdPerGBSecond;
    expect(html).toContain(`<tr><th scope="row">Sandbox<span class="u-sub">${units(1)} GiB-hours · ${units(1)} vCPU-minutes · ${units(4)} GB-hours</span></th><td class="num">${meterMoney(sandboxUsd)}</td></tr>`);
    expect(html).not.toContain("Other apps on the account");
  });

  it("says the figures are the whole account's, the sandbox's included, when the release named no application as this app's", async () => {
    for (const applications of [undefined, "", "app-sandbox=sandbox", "app-real=mine", "app-sandbox=this,app-real=real", "app real=this"]) {
      const html = await page(cloudflare(threeApps).fetcher, NOW, applications);
      expect(html, String(applications)).toContain("for the whole Cloudflare account, 1 November to 20 November (UTC days). This version of the app was not told which of the account's containers are its own, so the sandbox's are in these figures.");
      expect(html, String(applications)).not.toContain("Not this app's, not in the meter");
    }
  });

  it("is a short note, never an error page, when Cloudflare's figures could not be read", async () => {
    for (const [answer, text] of [
      [() => new Response("no", { status: 403 }), "Cloudflare refused the Analytics token"],
      [() => Promise.reject(new TypeError("fetch failed")), "Cloudflare could not be reached"],
    ] as const) {
      const html = await page(cloudflare(answer).fetcher);
      expect(html).toContain(`Cloudflare's figures could not be read: ${text}. Compare the total above with the Containers usage on the Cloudflare dashboard.`);
      expect(html).toContain("Owner-cost meter, per account");
    }
    const unset = await handleAdminUsers({ db: env.DB, viewerId: owner, now: NOW, cloudflare: { token: undefined, accountId: ACCOUNT, fetcher: cloudflare(docsAnswer).fetcher } }).then((r) => r.text());
    expect(unset).toContain("Cloudflare's figures could not be read: the Analytics token or the account id is not set on the Worker.");
  });

  it("reads Cloudflare live once on each view and writes nothing to D1", async () => {
    for (const answer of [docsAnswer, () => new Response("busy", { status: 429 })]) {
      const cf = cloudflare(answer);
      const before = await everyRow();
      for (const [i, later] of [0, 1, 60_000].entries()) {
        await page(cf.fetcher, new Date(NOW.getTime() + later));
        expect(cf.sent).toHaveLength(i + 1);
      }
      expect(cf.sent.every((x) => x.url === CLOUDFLARE_GRAPHQL_URL)).toBe(true);
      expect(await everyRow()).toEqual(before);
    }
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
      const sent = serve(answer);
      const response = await send(ADMIN_USERS_PATH);
      expect(response.status).toBe(200);
      expect(sent).toEqual([CLOUDFLARE_GRAPHQL_URL]);
      expect(await text(response)).not.toContain(TOKEN);
      expect(JSON.stringify(await everyRow())).not.toContain(TOKEN);
      vi.mocked(globalThis.fetch).mockRestore();
    }
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  it("reads Cloudflare once on each view of the page", async () => {
    const sent = serve(docsAnswer);
    for (let i = 0; i < 3; i++) expect((await send(ADMIN_USERS_PATH)).status).toBe(200);
    expect(sent).toEqual([CLOUDFLARE_GRAPHQL_URL, CLOUDFLARE_GRAPHQL_URL, CLOUDFLARE_GRAPHQL_URL]);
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
