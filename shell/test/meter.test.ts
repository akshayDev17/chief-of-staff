// The owner-cost meter (T23, design-v3 11.5): Cloudflare's prices as data,
// the sums over container_runs, the rows a real `Run` step writes around its
// container, the every-minute sweep of rows a step left open, and the two
// readouts, Platform Usage (the owner's own meter) and Admin · Users (every
// account's, image checks and the total).
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { clearAccessKeyCache } from "../src/access";
import { HOST_READ_CRON } from "../src/crons";
import { endStrandedContainerRuns, readContainerRuns, recordContainerStart } from "../src/meter/container-runs";
import { sumMeter, meterDay, type ContainerRunRow } from "../src/meter/meter";
import { billedMs, CLOUDFLARE_PRICES, containerUse } from "../src/meter/prices";
import { handlePlatformUsage } from "../src/meter/platform-usage-page";
import { handleAdminUsers } from "../src/meter/admin-users-page";
import { duration, meterMoney } from "../src/meter/readout";
import { runObjectName, type Run } from "../src/objects/run";
import { ADMIN_USERS_PATH, PLATFORM_USAGE_PATH, USAGE_PATH } from "../src/paths";
import v1Finished from "../../testdata/seam/v1/run-finished.reply.json";
import v1Waiting from "../../testdata/seam/v1/run-waiting.reply.json";
import { ENV, generateKey, serveCerts, signToken, type TestKey } from "./access-fixture";
import { fakeContainer, IMAGE_MAP } from "./fake-container";
import { failed, finished, parked } from "./run-fixture";
import { userFor } from "./test-plugin";

const TAG = "agent-v0.1.0-1";
const HOUR = 3_600_000;
// No Analytics token: Admin · Users reads nothing from Cloudflare
// (test/cloudflare-usage.test.ts covers that read).
const NO_CLOUDFLARE = { token: undefined, accountId: undefined, fetcher: (() => Promise.reject(new Error("no fetch expected"))) as typeof fetch };

// The database, with every statement it is sent recorded (as test/host-reads.test.ts).
function watched(db: D1Database): { db: D1Database; sent: string[] } {
  const sent: string[] = [];
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => (sent.push(sql.trim()), target.prepare(sql));
      if (prop === "batch" || prop === "exec") return (...args: unknown[]) => (sent.push(`<${String(prop)}>`), (target[prop] as (...a: unknown[]) => unknown)(...args));
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy, sent };
}

const open = () => env.DB.prepare("SELECT * FROM container_runs WHERE ended_at IS NULL ORDER BY id").all<Record<string, unknown>>().then((r) => r.results);
const allRows = () =>
  env.DB.prepare("SELECT id, user_id, run_id, size, site, started_at, ended_at FROM container_runs ORDER BY id").all<{ id: number; user_id: string; run_id: string; size: string; site: string; started_at: string; ended_at: string | null }>().then((r) => r.results);

describe("Cloudflare's prices", () => {
  it("are data with their source and date read, and give design-v3 11.5's worked hours", () => {
    expect(CLOUDFLARE_PRICES.rates.source).toBe("https://developers.cloudflare.com/containers/pricing/");
    expect(CLOUDFLARE_PRICES.instanceTypes.source).toBe("https://developers.cloudflare.com/containers/platform-details/limits/");
    expect(CLOUDFLARE_PRICES.read).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // basic, one hour: $0.0090 memory + $0.0180 CPU + $0.0010 disk = $0.0280.
    const basic = containerUse("basic", HOUR)!;
    expect(basic.memoryGiBSeconds).toBe(3600);
    expect(basic.vcpuSeconds).toBe(900);
    expect(basic.diskGBSeconds).toBe(14_400);
    expect(basic.usd).toBeCloseTo(0.028008, 9);
    // standard-1, one hour: $0.0360 + $0.0360 + $0.0020 = $0.0740.
    expect(containerUse("standard-1", HOUR)!.usd).toBeCloseTo(0.074016, 9);
    expect(containerUse("standard-9", HOUR)).toBeUndefined();
    expect(containerUse("toString", HOUR)).toBeUndefined();
  });

  it("count every 10 ms tick begun in full", () => {
    expect([0, 1, 10, 11, 1234].map(billedMs)).toEqual([0, 10, 10, 20, 1240]);
  });
});

describe("the meter's sums", () => {
  const month = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-01T00:00:00Z") };
  const NOW = new Date("2026-11-20T12:00:00Z");
  const row = (startedAt: string, endedAt: string | null, over: Partial<ContainerRunRow> = {}): ContainerRunRow => ({ userId: "u", site: "none", size: "basic", startedAt, endedAt, ...over });

  it("adds every size, day and site up to the same total, clipped to the month and cut at UTC midnight", () => {
    const meter = sumMeter(
      [
        // 30 s of it before the month: only the 30 s after midnight count.
        row("2026-10-31T23:59:30Z", "2026-11-01T00:00:30Z"),
        // Across midnight: 10 minutes on the 18th, 5 on the 19th.
        row("2026-11-18T23:50:00Z", "2026-11-19T00:05:00Z", { size: "standard-1", site: "example.com" }),
        row("2026-11-19T09:00:00Z", "2026-11-19T09:00:00.001Z"),
      ],
      month,
      NOW,
    );
    expect(meter.total.ms).toBe(30_000 + 900_000 + 10);
    expect(meter.byDay.map((d) => [d.key, d.ms])).toEqual([
      ["2026-11-01", 30_000],
      ["2026-11-18", 600_000],
      ["2026-11-19", 300_010],
    ]);
    expect(meter.bySize.map((s) => [s.key, s.ms])).toEqual([
      ["basic", 30_010],
      ["standard-1", 900_000],
    ]);
    expect(meter.bySite.map((s) => s.key)).toEqual(["example.com", "none"]);
    const sum = (lines: { usd: number }[]) => lines.reduce((a, l) => a + l.usd, 0);
    for (const lines of [meter.byDay, meter.bySize, meter.bySite]) expect(sum(lines)).toBeCloseTo(meter.total.usd, 12);
    expect(meter.total.usd).toBeCloseTo(containerUse("basic", 30_010)!.usd + containerUse("standard-1", 900_000)!.usd, 12);
  });

  it("counts a container still running up to now, and marks it running", () => {
    const meter = sumMeter([row("2026-11-20T11:59:00Z", null)], month, NOW);
    expect(meter.total).toMatchObject({ ms: 60_000, running: 1 });
    expect(meterDay(meter, "2026-11-20")).toMatchObject({ ms: 60_000, running: 1 });
    expect(meterDay(meter, "2026-11-19")).toMatchObject({ ms: 0, running: 0 });
  });

  it("counts a size with no price in time, names it, and never costs it as $0", () => {
    const meter = sumMeter([row("2026-11-20T10:00:00Z", "2026-11-20T11:00:00Z", { size: "standard-9" })], month, NOW);
    expect(meter.total).toMatchObject({ ms: HOUR, usd: 0, unpricedSizes: ["standard-9"] });
  });
});

describe("the readouts' figures", () => {
  it("keep four decimals below a dollar, and say so for less than a hundredth of a cent", () => {
    expect([0, 0.00004, 0.0035, 0.028008, 2.36].map(meterMoney)).toEqual(["$0.00", "under $0.0001", "$0.0035", "$0.0280", "$2.36"]);
    expect([0, 1234, 42_500, 451_000, 7_380_000].map(duration)).toEqual(["0 s", "1.23 s", "42.5 s", "7 min 31 s", "2 h 03 min"]);
  });
});

// A Run object holding a running run of `userId`, with the stand-in
// container as its own; `answers` are the image's replies, in order.
// `beforeRequest` runs before each request reaches the image.
// A run whose steps its alarm takes (test/run-fixture.ts), with the
// stand-in container as its own before it begins; `answers` are the image's
// replies to its steps, in order. `begin` queues the first step when
// `text` is given; without it the run takes no step.
async function runOf(userId: string, answers: unknown[], opts: Parameters<typeof fakeContainer>[2] & { tag?: string; beforeRequest?: (path: string) => Promise<void> } = {}) {
  const runId = crypto.randomUUID();
  const tag = opts.tag ?? TAG;
  const stub = env.RUN.getByName(runObjectName(userId, runId));
  const fake = fakeContainer(IMAGE_MAP, () => ({ ...(answers.shift() as object), image: tag }), opts);
  // Each request to the container first notes the meter's open rows, so a
  // test sees the row open while its container runs.
  const openAtRequest: number[] = [];
  const port = fake.container.getTcpPort.bind(fake.container);
  (fake.container as { getTcpPort: unknown }).getTcpPort = (p: number) => ({
    fetch: async (url: string, init?: RequestInit) => {
      openAtRequest.push((await open()).length);
      await opts.beforeRequest?.(new URL(url).pathname);
      return port(p).fetch(url, init);
    },
  });
  await runInDurableObject(stub, (_run: Run, state) => {
    Object.defineProperty(state, "container", { value: fake.container, configurable: true });
  });
  const begin = (text?: string) => stub.begin({ userId, runId, type: "proof", imageTag: tag, text });
  return { runId, stub, fake, begin, openAtRequest };
}

describe("a run's step, metered", () => {
  let userId: string;
  beforeEach(async () => {
    userId = (await userFor("meter-sub")).id;
  });

  it("writes one basic row, open while its container runs and closed once the container is stopped", async () => {
    const { runId, stub, fake, begin, openAtRequest } = await runOf(userId, [v1Finished]);
    await begin("x");
    await finished(stub);
    expect(fake.isRunning()).toBe(false);
    expect(openAtRequest.length).toBeGreaterThan(0);
    expect(openAtRequest.every((n) => n === 1)).toBe(true);
    const [row] = await allRows();
    expect(row).toMatchObject({ user_id: userId, run_id: runId, size: "basic", site: "none" });
    expect(row!.ended_at).not.toBeNull();
    expect(row!.ended_at! >= row!.started_at).toBe(true);
    expect(await allRows()).toHaveLength(1);
  });

  it("writes a row for each container: a parked run's resume is a new row with the same run", async () => {
    const { runId, stub, begin } = await runOf(userId, [v1Waiting, v1Finished]);
    await begin("x");
    await parked(stub);
    expect(await stub.answer(v1Waiting.waiting.call_id, { answer: "yes" }, "reply")).toMatchObject({ changed: true });
    await finished(stub);
    const rows = await allRows();
    expect(rows.map((r) => r.run_id)).toEqual([runId, runId]);
    expect(rows.every((r) => r.ended_at !== null)).toBe(true);
  });

  it("closes the row when the step fails, or the image started is not the tag", async () => {
    const failing = await runOf(userId, [{ ...v1Finished, outcome: "lost" }]);
    await failing.begin("x");
    expect((await failed(failing.stub)).steps[0]!.detail).toContain("no such outcome lost");
    // Fails just after its container starts, in startAgent.
    const wrong = await runOf(userId, [], { infoTag: "agent-v0.1.0-2" });
    await wrong.begin("x");
    expect((await failed(wrong.stub)).steps[0]!.detail).toContain("the image says it is agent-v0.1.0-2");
    expect(wrong.fake.isRunning()).toBe(false);
    expect(await allRows()).toHaveLength(2);
    expect(await open()).toEqual([]);
  });

  it("writes nothing for a tag not in the image map, which starts nothing", async () => {
    const { stub, fake, begin } = await runOf(userId, [v1Finished], { tag: "agent-v0.0.9-1" });
    await begin("x");
    expect((await failed(stub)).steps[0]!.detail).toContain("not in this Worker version's image map");
    expect(fake.calls).toEqual([]);
    expect(await allRows()).toEqual([]);
  });

  it("refuses the step before its container starts when the row cannot be written, so no container runs unmetered", async () => {
    // container_runs refuses every new row while this trigger stands.
    await env.DB.prepare("CREATE TRIGGER meter_refuses BEFORE INSERT ON container_runs BEGIN SELECT RAISE(ABORT, 'container_runs refused'); END").run();
    try {
      const { stub, fake, begin } = await runOf(userId, [v1Finished]);
      await begin("x");
      const { record, steps } = await failed(stub);
      expect(steps[0]!.detail).toContain("container_runs refused");
      expect(fake.calls.filter((c) => c[0] === "start")).toEqual([]);
      expect(record).toMatchObject({ promptVersion: null });
      expect(await allRows()).toEqual([]);
    } finally {
      await env.DB.prepare("DROP TRIGGER meter_refuses").run();
    }
  });

  it("closes an earlier row of the same run left open when its next step starts", async () => {
    const { runId, stub, begin } = await runOf(userId, [v1Finished]);
    const stranded = await recordContainerStart(env.DB, { userId, runId, size: "basic" }, new Date("2026-11-20T10:00:00Z"));
    await begin("x");
    await finished(stub);
    const rows = await allRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: stranded });
    expect(rows.every((r) => r.ended_at !== null)).toBe(true);
  });
});

describe("the sweep of rows a step left open", () => {
  let userId: string;
  beforeEach(async () => {
    userId = (await userFor("sweep-sub")).id;
  });

  it("costs one read on the open rows' index and no write when no row is open, however many closed rows there are", async () => {
    const endInRun = vi.fn();
    const idle = watched(env.DB);
    expect(await endStrandedContainerRuns(idle.db, endInRun)).toBeUndefined();
    // Closed rows (finished steps) change nothing: still the one read.
    await env.DB.batch(
      Array.from({ length: 5 }, () =>
        env.DB.prepare("INSERT INTO container_runs (user_id, run_id, size, started_at, ended_at) VALUES (?, ?, 'basic', '2026-11-20T10:00:00Z', '2026-11-20T10:00:30Z')").bind(userId, crypto.randomUUID()),
      ),
    );
    expect(await endStrandedContainerRuns(idle.db, endInRun)).toBeUndefined();
    expect(endInRun).not.toHaveBeenCalled();
    expect(idle.sent).toHaveLength(2);
    expect(idle.sent.every((s) => /^SELECT\b/i.test(s) && s === idle.sent[0])).toBe(true);
    // That read touches only open rows: SQLite plans it on migration 0019's partial index.
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${idle.sent[0]}`).all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" ")).toContain("container_runs_open");
  });

  it("adds that one read, and no write, to the idle every-minute tick", async () => {
    const tick = { cron: HOST_READ_CRON, scheduledTime: Date.parse("2026-11-20T10:05:00Z"), noRetry: () => {} } as ScheduledController;
    const idle = watched(env.DB);
    await worker.scheduled(tick, { DB: idle.db, RUN: env.RUN } as never);
    const ours = idle.sent.filter((s) => /container_runs/.test(s));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(/^SELECT\b/i);
  });

  it("closes a row whose run has no step in its container, stopping a container left running for no step", async () => {
    const { runId, stub, fake, begin } = await runOf(userId, []);
    await begin();
    const id = await recordContainerStart(env.DB, { userId, runId, size: "basic" }, new Date("2026-11-20T10:00:00Z"));
    // A container its object's earlier instance left running.
    fake.container.start({ image: IMAGE_MAP[TAG], instance: "basic" } as ContainerStartupOptions);
    const swept = await endStrandedContainerRuns(env.DB, (o) => stub.endStrandedContainerRun(o.id));
    expect(swept).toEqual({ ended: [id], stepping: [], failed: [] });
    expect(fake.isRunning()).toBe(false);
    expect(await open()).toEqual([]);
  });

  it("keeps the row of a step in its container now open", async () => {
    // The step's request to the image waits until the sweep has run. The
    // step runs in the object's alarm and the sweep in the test, so they
    // share flags, not promises, which belong to one request each.
    let reached = false;
    let released = false;
    const pause = () => new Promise((r) => setTimeout(r, 5));
    const { stub, begin } = await runOf(userId, [v1Finished], {
      beforeRequest: async (path) => {
        if (path !== "/v1/run") return;
        reached = true;
        while (!released) await pause();
      },
    });
    await begin("x");
    while (!reached) await pause();
    const [row] = await open();
    const sweepDb = watched(env.DB);
    const swept = await endStrandedContainerRuns(sweepDb.db, (o) => stub.endStrandedContainerRun(o.id));
    released = true;
    expect(swept).toEqual({ ended: [], stepping: [row!.id], failed: [] });
    // A live step's row costs the sweep its one read and no write.
    expect(sweepDb.sent).toHaveLength(1);
    expect(sweepDb.sent[0]).toMatch(/^SELECT\b/i);
    expect((await finished(stub)).steps[0]).toMatchObject({ outcome: "finished" });
    expect(await open()).toEqual([]);
  });

  it("ends each row on its own: one whose object refuses fails alone", async () => {
    const good = await runOf(userId, []);
    await good.begin();
    const kept = await recordContainerStart(env.DB, { userId, runId: good.runId, size: "basic" }, new Date("2026-11-20T10:00:00Z"));
    const orphan = await recordContainerStart(env.DB, { userId, runId: crypto.randomUUID(), size: "basic" }, new Date("2026-11-20T10:00:00Z"));
    const swept = await endStrandedContainerRuns(env.DB, (o) => env.RUN.getByName(runObjectName(o.userId, o.runId)).endStrandedContainerRun(o.id));
    expect(swept?.ended).toEqual([kept]);
    expect(swept?.failed.map((f) => f.id)).toEqual([orphan]);
    expect(swept?.failed[0]!.error).toContain("holds no run");
  });

  it("runs on the every-minute cron, on the real Run objects", async () => {
    const runId = crypto.randomUUID();
    await env.RUN.getByName(runObjectName(userId, runId)).begin({ userId, runId, type: "proof", imageTag: TAG });
    await recordContainerStart(env.DB, { userId, runId, size: "basic" }, new Date("2026-11-20T10:00:00Z"));
    const tick = { cron: HOST_READ_CRON, scheduledTime: Date.parse("2026-11-20T10:05:00Z"), noRetry: () => {} } as ScheduledController;
    await worker.scheduled(tick, { DB: env.DB, RUN: env.RUN } as never);
    expect(await open()).toEqual([]);
  });
});

describe("the readouts", () => {
  const NOW = new Date("2026-11-20T12:00:00Z");
  let owner: string;
  let friend: string;

  const insert = (userId: string, startedAt: string, endedAt: string | null, size = "basic") =>
    env.DB.prepare("INSERT INTO container_runs (user_id, run_id, size, started_at, ended_at) VALUES (?, ?, ?, ?, ?)").bind(userId, crypto.randomUUID(), size, startedAt, endedAt).run();

  beforeEach(async () => {
    owner = (await userFor("owner-sub")).id;
    friend = (await userFor("friend-sub")).id;
    await insert(owner, "2026-11-19T09:00:00Z", "2026-11-19T10:00:00Z");
    await insert(owner, "2026-11-20T11:59:00Z", null);
    await insert(owner, "2026-10-20T09:00:00Z", "2026-10-20T10:00:00Z");
    await insert(friend, "2026-11-20T08:00:00Z", "2026-11-20T08:30:00Z", "standard-1");
  });

  it("Platform Usage shows the signed-in account's own meter this month, and no other account's", async () => {
    const html = await (await handlePlatformUsage({ db: env.DB, userId: owner, now: NOW })).text();
    const meter = sumMeter(await readContainerRuns(env.DB, { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-01T00:00:00Z") }, owner), { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-01T00:00:00Z") }, NOW);
    expect(meter.total.ms).toBe(HOUR + 60_000);
    expect(html).toContain("Running it, paid by you to Cloudflare");
    expect(html).toContain(`<span class="big">${meterMoney(meter.total.usd)}</span>`);
    expect(html).toContain("1/4 vCPU, 1 GiB, 4 GB");
    expect(html).not.toContain("standard-1");
    expect(html).toContain("running now");
    expect(html).toContain("20 November");
    expect(html).toContain("No job site");
    expect(html).toContain(CLOUDFLARE_PRICES.rates.source);
    expect(html).toContain("$0.0000025 per GiB-second");
    expect(html).toContain("$0.00000007 per GB-second");
    expect(html).toContain(`href="${USAGE_PATH}"`);
    for (const what of ["Reader browser", "Storage", "Mail"]) expect(html).toContain(`<b>${what}.</b>`);
  });

  it("Platform Usage says so when nothing has run this month", async () => {
    const someone = (await userFor("idle-sub")).id;
    const html = await (await handlePlatformUsage({ db: env.DB, userId: someone, now: NOW })).text();
    expect(html).toContain('<span class="big">$0.00</span>');
    expect(html).toContain("No container has run for your account this month.");
  });

  it("Admin · Users shows every account's meter, the viewer's first, the image checks, and their total", async () => {
    const idle = (await userFor("idle-sub")).id;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO agent_image_checks (tag, requested_at, requested_by, started_at, done_at, ok) VALUES ('t', '2026-11-19T00:00:00Z', 'x', '2026-11-19T00:00:00Z', '2026-11-19T00:01:00Z', 1)"),
      env.DB.prepare("INSERT INTO agent_image_checks (tag, requested_at, requested_by, started_at) VALUES ('t', '2026-11-19T00:00:00Z', 'x', '2026-11-19T00:02:00Z')"),
    ]);
    const html = await (await handleAdminUsers({ db: env.DB, viewerId: owner, now: NOW, cloudflare: NO_CLOUDFLARE })).text();
    const shown = html.replaceAll("<wbr>", "");
    const order = ["owner-sub@example.com", "friend-sub@example.com", "idle-sub@example.com", "Image checks", "Total this month"].map((s) => shown.indexOf(s));
    expect(html).toContain("owner-sub@<wbr>example<wbr>.com");
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("you, the owner");
    expect(idle).toBeTruthy();
    const total = containerUse("basic", HOUR + 60_000)!.usd + containerUse("standard-1", 30 * 60_000)!.usd + containerUse("basic", 60_000)!.usd;
    expect(html).toContain(`<span class="big">${meterMoney(total)}</span>`);
    expect(html).toContain("One image check this month has not finished, either still running or stopped mid-check");
  });

  it("Admin · Users does not report a check left unfinished last month as this month's", async () => {
    await env.DB.prepare("INSERT INTO agent_image_checks (tag, requested_at, requested_by, started_at) VALUES ('t', '2026-10-15T00:00:00Z', 'x', '2026-10-15T00:00:00Z')").run();
    const html = await (await handleAdminUsers({ db: env.DB, viewerId: owner, now: NOW, cloudflare: NO_CLOUDFLARE })).text();
    expect(html).toContain("Image checks");
    expect(html).not.toContain("this month has not finished");
    expect(html).not.toContain("this month have not finished");
    expect(html).toContain("CPU: Cloudflare's will be lower.");
  });
});

describe("the readouts' routes", () => {
  const APP_ORIGIN = "https://cos.example.com";
  let accessKey: TestKey;
  beforeAll(async () => {
    accessKey = await generateKey("kid-meter");
  });
  beforeEach(() => clearAccessKeyCache());
  afterEach(() => vi.restoreAllMocks());

  const send = (request: Request) => worker.fetch(request, { ...env, ...ENV, APP_ORIGIN });

  it("serves both to the signed-in owner, and neither without a sign-in", async () => {
    for (const path of [PLATFORM_USAGE_PATH, ADMIN_USERS_PATH]) {
      expect((await send(new Request(`${APP_ORIGIN}${path}`))).status, path).toBe(403);
      serveCerts(() => [accessKey]);
      const response = await send(new Request(`${APP_ORIGIN}${path}`, { headers: { "cf-access-jwt-assertion": await signToken(accessKey) } }));
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toContain("text/html");
      vi.restoreAllMocks();
    }
  });
});
