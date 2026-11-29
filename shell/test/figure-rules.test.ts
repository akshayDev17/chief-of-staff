// The rules a figure was worked out under, and the one refresh lease
// (src/prices/refresh.ts, src/prices/host-reads.ts, migration 0023): a figure
// under older rules is never carried forward but read again like a new
// model's; after a release that changes the rules, the every-minute run takes
// the fresh snapshot by itself and reads them in its usual batches; no two
// refreshes, from any caller, ever overlap; and Admin · Price table counts
// the figures that give their model's most output.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { DAILY_CRON } from "../src/crons";
import { HOST_READS_PER_RUN, readHostsWaiting, readWaitingHosts } from "../src/prices/host-reads";
import { outputBoundsOf, readOutputBounds } from "../src/prices/output-bounds";
import { renderPriceTablePage } from "../src/prices/page";
import { HOST_READS_NOW, REFRESH_LEASE_MS, refreshPrices } from "../src/prices/refresh";
import { currentSnapshot, listSnapshots, readCurrentCatalog, readFigures, readHostReads, type StoredFigure } from "../src/prices/store";
import { FIGURE_RULES } from "../src/prices/tiers";
import { fakeFetch, MODELS, type Sent } from "./fake-sources";

const LUNA = MODELS.data.find((m) => m.id === "openai/gpt-6-luna")!;
const listOf = (extra: number) => ({
  data: [...MODELS.data, ...Array.from({ length: extra }, (_, i) => ({ ...LUNA, id: `test/extra-${String(i).padStart(3, "0")}`, name: `Test: Extra ${i}` }))],
});
// The fixture tiers five paid models; the tests add 130 more, so a re-read
// takes three runs.
const FIXTURE_PAID = 5;
const EXTRA = 130;
const PAID = FIXTURE_PAID + EXTRA;

const modelOf = (s: Sent): string => decodeURI(new URL(s.url).pathname.replace(/^\/api\/v1\/models\//, "").replace(/\/endpoints$/, ""));
// Every model's two hosts, each listing the most output one call can give.
const cappedHosts = (s: Sent) =>
  Response.json({
    data: {
      id: modelOf(s),
      endpoints: [1, 3].map((p) => ({ pricing: { prompt: String(p / 1e6), completion: String((p + 1) / 1e6) }, service_tier: null, supported_parameters: ["tools"], status: 0, max_completion_tokens: 8192 * p })),
    },
  });
const sources = (more: Parameters<typeof fakeFetch>[0] = {}) => fakeFetch({ models: () => Response.json(listOf(EXTRA)), endpoints: cappedHosts, ...more });
const modelReads = (f: { sent: Sent[] }) => f.sent.filter((s) => s.url === "https://openrouter.ai/api/v1/models").length;
const endpointReads = (f: { sent: Sent[] }) => f.sent.filter((s) => s.url.endsWith("/endpoints")).length;

const AT = new Date("2026-11-29T06:00:00Z");
const minute = (n: number) => new Date(AT.getTime() + n * 60_000);

const button = (fetcher: typeof fetch, now: Date) => refreshPrices({ db: env.DB, fetcher, now, hostReadsNow: HOST_READS_NOW, hostRetryPauseMs: 0 });
const daily = (fetcher: typeof fetch, now = AT) => refreshPrices({ db: env.DB, fetcher, now, daily: true, hostRetryPauseMs: 0 });
const run = (fetcher: typeof fetch, now: Date) => readWaitingHosts({ db: env.DB, fetcher, now, hostRetryPauseMs: 0 });
const figures = async () => readFigures(env.DB, (await currentSnapshot(env.DB))!.id);
const paidOf = (f: StoredFigure[]) => f.filter((x) => !x.free);

// The current snapshot as the Worker before this release left it: every
// figure under the older rules and with no most output (`models`: only
// these models').
async function underOlderRules(models?: string[]): Promise<void> {
  const id = (await currentSnapshot(env.DB))!.id;
  await env.DB.prepare("UPDATE model_price_figures SET rules = 1, max_output = NULL WHERE snapshot_id = ?1 AND (?2 IS NULL OR model IN (SELECT value FROM json_each(?2)))")
    .bind(id, models ? JSON.stringify(models) : null)
    .run();
}

afterEach(() => vi.restoreAllMocks());

describe("a figure under older rules", () => {
  it("is never carried forward: Refresh model list leaves every one waiting at its headline price, like a new model's", async () => {
    await daily(sources());
    await underOlderRules();
    const fetcher = sources();
    const refreshed = await button(fetcher, minute(10));
    expect(refreshed).toMatchObject({ busy: false, hostsWaiting: PAID });
    expect(endpointReads(fetcher)).toBe(0);
    const f = await figures();
    expect(f.every((x) => x.rules === FIGURE_RULES)).toBe(true);
    expect(paidOf(f).every((x) => x.basis === "unread" && x.maxOutput === undefined && x.readAt === minute(10).toISOString())).toBe(true);
    expect(await readHostsWaiting(env.DB, minute(10))).toEqual({ waiting: PAID, done: 0, started: false });
  });

  it("is read again while the user waits when only a few are under older rules, and every other figure carries", async () => {
    await daily(sources());
    const before = new Map((await figures()).map((x) => [x.model, x]));
    await underOlderRules(["test/extra-000", "test/extra-001"]);
    const fetcher = sources();
    await button(fetcher, minute(10));
    expect(fetcher.sent.filter((s) => s.url.endsWith("/endpoints")).map(modelOf).sort()).toEqual(["test/extra-000", "test/extra-001"]);
    // A free model's figure is worked out again at every refresh, at 0.
    const after = paidOf(await figures());
    for (const x of after) {
      if (x.model.startsWith("test/extra-00") && Number(x.model.slice(-1)) < 2) expect(x).toMatchObject({ rules: FIGURE_RULES, basis: "hosts", maxOutput: 24_576, readAt: minute(10).toISOString() });
      else expect(x).toEqual(before.get(x.model));
    }
    expect(await readHostsWaiting(env.DB, minute(10))).toBeUndefined();
  });

  it("carries a figure under the current rules as it was, its most output with it", async () => {
    await daily(sources());
    const before = await figures();
    expect(paidOf(before).every((x) => x.maxOutput === 24_576)).toBe(true);
    const fetcher = sources();
    await button(fetcher, minute(10));
    expect(endpointReads(fetcher)).toBe(0);
    expect(paidOf(await figures())).toEqual(paidOf(before));
  });

  it("waits at its headline price when OpenRouter's list cannot be read, where one under the current rules is kept", async () => {
    await daily(sources());
    await underOlderRules(["test/extra-000"]);
    await button(sources({ models: () => new Response("down", { status: 503 }) }), minute(10));
    expect((await currentSnapshot(env.DB))!.status).toBe("partial");
    const f = await figures();
    expect(f.find((x) => x.model === "test/extra-000")).toMatchObject({ rules: FIGURE_RULES, basis: "unread", readAt: minute(10).toISOString() });
    expect(f.find((x) => x.model === "test/extra-001")).toMatchObject({ basis: "hosts", maxOutput: 24_576, readAt: AT.toISOString() });
    expect(await readHostsWaiting(env.DB, minute(10))).toEqual({ waiting: 1, done: 0, started: false });
    // And the next run reads it.
    expect(await run(sources(), minute(11))).toMatchObject({ tried: 1, left: 0 });
    expect((await figures()).find((x) => x.model === "test/extra-000")).toMatchObject({ basis: "hosts", maxOutput: 24_576 });
  });
});

describe("after a release that changes the figure rules", () => {
  it("the first minute's run takes a fresh snapshot with no gate, and the next runs read every figure again in their usual batches", async () => {
    await daily(sources());
    const old = (await currentSnapshot(env.DB))!.id;
    await underOlderRules();
    // The pages say hosts wait before the fresh snapshot is taken.
    expect(await readHostsWaiting(env.DB, minute(1))).toEqual({ waiting: 0, done: 0, started: false });

    const first = sources();
    const fresh = await run(first, minute(1));
    expect(fresh).toEqual({ snapshotId: old + 1, tried: 0, left: PAID, refreshed: true });
    expect([modelReads(first), endpointReads(first)]).toEqual([1, 0]);
    expect(paidOf(await figures()).every((x) => x.basis === "unread" && x.rules === FIGURE_RULES)).toBe(true);

    const reads: number[] = [];
    for (let m = 2; m <= 4; m++) {
      const fetcher = sources();
      expect(await run(fetcher, minute(m))).toMatchObject({ snapshotId: old + 1 });
      expect(modelReads(fetcher)).toBe(0);
      reads.push(endpointReads(fetcher));
    }
    expect(reads).toEqual([HOST_READS_PER_RUN, HOST_READS_PER_RUN, PAID - 2 * HOST_READS_PER_RUN]);
    expect((await currentSnapshot(env.DB))!.id).toBe(old + 1);
    expect(await readHostReads(env.DB, old + 1)).toMatchObject({ waiting: PAID, done: PAID, finishedAt: minute(4).toISOString() });
    const f = await figures();
    expect(paidOf(f).every((x) => x.basis === "hosts" && x.maxOutput === 24_576 && x.rules === FIGURE_RULES)).toBe(true);
    expect(await readOutputBounds(env.DB)).toEqual({
      total: f.length,
      bound: PAID,
      without: f.filter((x) => x.free).map((x) => ({ model: x.model, reason: "free" })).sort((a, b) => (a.model < b.model ? -1 : 1)),
    });
    // Then a run finds nothing to do.
    const idle = sources();
    expect(await run(idle, minute(5))).toBeUndefined();
    expect(idle.sent).toEqual([]);
  });
});

describe("the refresh lease", () => {
  // A refresh whose read of OpenRouter's list waits until `release` is called.
  function held() {
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const fetcher = sources({ models: async () => (await gate, Response.json(listOf(EXTRA))) });
    return { fetcher, release };
  }

  it("lets no other refresh run alongside one: not the daily one, nor Refresh model list, nor the every-minute run's", async () => {
    await daily(sources());
    await underOlderRules();
    const snapshots = (await listSnapshots(env.DB)).length;
    const { fetcher, release } = held();
    const first = button(fetcher, minute(10));
    // Wait until the first holds the lease and is reading the list.
    while (!fetcher.sent.length) await new Promise((r) => setTimeout(r, 0));

    const others = sources();
    expect(await daily(others, minute(10))).toEqual({ busy: true });
    expect(await button(others, minute(10))).toEqual({ busy: true });
    expect(await run(others, minute(10))).toBeUndefined();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockImplementation(others);
    await worker.scheduled({ cron: DAILY_CRON, scheduledTime: minute(10).getTime(), noRetry: () => {} } as ScheduledController, { DB: env.DB } as never);
    expect(log).toHaveBeenCalledWith("price refresh: another refresh is running, so this one read nothing");
    expect(others.sent).toEqual([]);
    expect(await readHostsWaiting(env.DB, minute(10))).toMatchObject({ refreshing: true });

    release();
    expect(await first).toMatchObject({ busy: false, snapshotId: expect.any(Number) });
    expect((await listSnapshots(env.DB)).length).toBe(snapshots + 1);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM price_refresh_lease").first<{ n: number }>()).toEqual({ n: 0 });
    expect(await readHostsWaiting(env.DB, minute(10))).not.toHaveProperty("refreshing");
    // Once it is let go, the next refresh runs.
    expect(await button(sources(), minute(12))).toMatchObject({ busy: false });
  });

  it("is let go when the refresh fails", async () => {
    await daily(sources());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = { ...env.DB, prepare: (sql: string) => env.DB.prepare(sql), batch: () => Promise.reject(new Error("D1 is down")) } as unknown as D1Database;
    await expect(refreshPrices({ db: broken, fetcher: sources(), now: minute(10), hostReadsNow: HOST_READS_NOW })).rejects.toThrow("D1 is down");
    expect(await env.DB.prepare("SELECT count(*) AS n FROM price_refresh_lease").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("is taken over from a refresh that stopped without letting go, once it is REFRESH_LEASE_MS old", async () => {
    await daily(sources());
    await env.DB.prepare("INSERT INTO price_refresh_lease (id, holder, taken_at) VALUES (1, 'stopped', ?)").bind(minute(10).toISOString()).run();
    expect(await button(sources(), new Date(minute(10).getTime() + REFRESH_LEASE_MS - 1000))).toEqual({ busy: true });
    expect(await button(sources(), new Date(minute(10).getTime() + REFRESH_LEASE_MS + 1000))).toMatchObject({ busy: false });
  });
});

describe("the count of figures that give their model's most output", () => {
  const figure = (model: string, extra: Partial<StoredFigure> = {}): StoredFigure => ({
    rules: FIGURE_RULES, provider: "openrouter", model, usd: 1, basis: "hosts", hosts: 2, free: false, readAt: AT.toISOString(), ...extra,
  });
  const catalog = { readAt: AT.toISOString(), models: [{ id: "has/context", name: "", tools: true, contextLength: 128_000 }, { id: "no/context", name: "", tools: true }] };

  it("counts the bound ones and says why each other one is not", () => {
    const queued = { waiting: 2, done: 0, queuedAt: minute(5).toISOString() };
    const bounds = outputBoundsOf(
      [
        figure("bound/one", { maxOutput: 8192 }),
        figure("bound/old", { maxOutput: 8192, rules: 1 }),
        figure("free/one", { free: true, basis: "unread", usd: 0 }),
        figure("queued/one", { basis: "unread", readAt: minute(5).toISOString() }),
        figure("tried/one", { basis: "unread", readAt: minute(6).toISOString() }),
        figure("has/context"),
        figure("no/context", { basis: "no_host", hosts: 0 }),
      ],
      catalog,
      queued,
    );
    expect(bounds).toEqual({
      total: 7,
      bound: 1,
      without: [
        { model: "bound/old", reason: "waiting" },
        { model: "free/one", reason: "free" },
        { model: "has/context", reason: "context_window" },
        { model: "no/context", reason: "neither" },
        { model: "queued/one", reason: "waiting" },
        { model: "tried/one", reason: "unread" },
      ],
    });
    // Once the background read is done, a figure still at the headline was tried and not read.
    expect(outputBoundsOf([figure("queued/one", { basis: "unread", readAt: minute(5).toISOString() })], catalog, { ...queued, finishedAt: minute(7).toISOString() }).without).toEqual([
      { model: "queued/one", reason: "unread" },
    ]);
  });

  it("shows on Admin · Price table, read only", async () => {
    await daily(sources({ endpoints: (s) => (modelOf(s) === "test/extra-000" ? Response.json({ data: { endpoints: [{ pricing: { prompt: "0.000001", completion: "0.000002" }, service_tier: null, supported_parameters: ["tools"], status: 0 }] } }) : cappedHosts(s)) }));
    const bounds = (await readOutputBounds(env.DB))!;
    const free = (await figures()).filter((x) => x.free).length;
    expect(bounds).toMatchObject({ total: PAID + free, bound: PAID - 1 });
    expect(bounds.without.find((w) => w.model === "test/extra-000")).toEqual({ model: "test/extra-000", reason: "context_window" });
    expect((await readCurrentCatalog(env.DB))!.models.find((m) => m.id === "test/extra-000")!.contextLength).toBe(LUNA.context_length);
    const html = renderPriceTablePage({ snapshot: await currentSnapshot(env.DB), rows: [], alerts: [], sort: { column: "provider", dir: "asc" }, strength: { figures: new Map() }, outputBounds: bounds });
    expect(html).toContain(`<strong data-bound="${PAID - 1}" data-total="${PAID + free}">${PAID - 1} of ${PAID + free}</strong> figures in the current snapshot give their model's most output.`);
    expect(html).toContain('data-reason="context_window"><span class="num">1</span>: not every host lists its most output; bounded by its context window instead');
  });
});
