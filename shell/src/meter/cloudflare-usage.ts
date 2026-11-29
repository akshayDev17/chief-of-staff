// Cloudflare's own Containers usage for the month (design-v3 11.5), read
// from its GraphQL Analytics API so Admin · Users can set it beside the
// owner-cost meter's total (admin-users-page.ts).
//
//   readCloudflareUsage(read) -> UsageRead          one live read, never thrown
//   parseUsageAnswer(json, month, today) -> UsageRead   pure
//   cloudflareUsageForPage(deps) -> PageUsage        the stored read, refreshed when older than USAGE_TTL_MS
//
// The dataset is `containersUsageAdaptiveGroups`, which Cloudflare's docs
// name as "the ones to use when estimating your billing costs" and as the
// figures behind the dashboard's usage estimates (Querying Containers
// metrics with GraphQL, dateModified 2026-04-23). Its sums are CPU time in
// seconds and allocated memory and disk in byte-seconds, for the whole
// Cloudflare account, by UTC day. It has no instance-type dimension, so the
// comparison is on the three resources and what they cost, not per size.
//
// Read only: one POST of one query, with the read-only Analytics token
// (CF_ANALYTICS_TOKEN, a Worker secret) in its Authorization header and the
// account id (CF_ACCOUNT_ID, which the release passes from the production
// environment's CLOUDFLARE_ACCOUNT_ID) as a variable. The token goes into
// that header and nowhere else: a failure is one of the short codes below,
// never a message from Cloudflare or from the runtime, so no page, log,
// stored row or route can carry it.

export const CLOUDFLARE_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

// A stored read younger than this is shown as it is; an older one is read
// again on the page view that finds it, success or failure alike, so a
// failing API is asked at most once every ten minutes too.
export const USAGE_TTL_MS = 10 * 60_000;

// How long one live read may take before the page shows the note instead.
export const USAGE_TIMEOUT_MS = 5_000;

export type UsageFailure = "not-set" | "timeout" | "unreachable" | "refused" | "rate-limited" | "error" | "shape";

// Cloudflare's sums for the month, from the 1st to `throughDay` (UTC days).
export interface CloudflareUsage {
  month: string;
  throughDay: string;
  memoryByteSeconds: number;
  cpuSeconds: number;
  diskByteSeconds: number;
}

export type UsageRead = { ok: true; usage: CloudflareUsage } | { ok: false; failure: UsageFailure };

// What Admin · Users shows: the latest good figures this month, if any, when
// they were read, and the failure of the latest try when it failed.
export interface PageUsage {
  usage?: CloudflareUsage;
  readAt?: string;
  failure?: UsageFailure;
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

// The documented query (the docs' own, without txBytes), the month's UTC days
// written into it: dates the app makes itself, never input.
export const usageQuery = (month: string, today: string): string =>
  `query ContainersUsage($accountTag: String) { viewer { accounts(filter: {accountTag: $accountTag}) { containersUsageAdaptiveGroups(limit: 31, filter: {date_geq: "${month}-01", date_leq: "${today}"}, orderBy: [date_ASC]) { dimensions { date } sum { cpuTimeSec allocatedMemory allocatedDisk } } } } }`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// A sum Cloudflare left out or sent as null is nothing used; anything else that is not a number is a shape we do not know.
const sumField = (sum: Record<string, unknown>, name: string): number | undefined => {
  const v = sum[name];
  if (v === undefined || v === null) return 0;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
};

export function parseUsageAnswer(json: unknown, month: string, today: string): UsageRead {
  if (!isRecord(json)) return { ok: false, failure: "shape" };
  if (Array.isArray(json.errors) && json.errors.length) return { ok: false, failure: "error" };
  const accounts = isRecord(json.data) && isRecord(json.data.viewer) ? json.data.viewer.accounts : undefined;
  if (!Array.isArray(accounts) || accounts.length !== 1 || !isRecord(accounts[0])) return { ok: false, failure: "shape" };
  const groups = accounts[0].containersUsageAdaptiveGroups;
  if (!Array.isArray(groups)) return { ok: false, failure: "shape" };
  const usage: CloudflareUsage = { month, throughDay: today, memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0 };
  for (const g of groups) {
    if (!isRecord(g) || !isRecord(g.sum)) return { ok: false, failure: "shape" };
    const [memory, cpu, disk] = [sumField(g.sum, "allocatedMemory"), sumField(g.sum, "cpuTimeSec"), sumField(g.sum, "allocatedDisk")];
    if (memory === undefined || cpu === undefined || disk === undefined) return { ok: false, failure: "shape" };
    usage.memoryByteSeconds += memory;
    usage.cpuSeconds += cpu;
    usage.diskByteSeconds += disk;
  }
  return { ok: true, usage };
}

export interface UsageReadDeps {
  token: string | undefined;
  accountId: string | undefined;
  fetcher: typeof fetch;
  now: Date;
}

const failureOfStatus = (status: number): UsageFailure => (status === 401 || status === 403 ? "refused" : status === 429 ? "rate-limited" : "error");

// The token and a well-formed account id (32 hex digits), or undefined when either is not set.
function credentials({ token, accountId }: Pick<UsageReadDeps, "token" | "accountId">): { token: string; tag: string } | undefined {
  const [t, tag] = [token?.trim(), accountId?.trim()];
  return t && tag && /^[0-9a-f]{32}$/i.test(tag) ? { token: t, tag } : undefined;
}

export async function readCloudflareUsage(deps: UsageReadDeps): Promise<UsageRead> {
  const { fetcher, now } = deps;
  const set = credentials(deps);
  if (!set) return { ok: false, failure: "not-set" };
  const { token, tag } = set;
  const month = monthOf(now);
  const today = day(now);
  let response: Response;
  try {
    response = await fetcher(CLOUDFLARE_GRAPHQL_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query: usageQuery(month, today), variables: { accountTag: tag } }),
      signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
    });
  } catch (e) {
    // Only the error's name is looked at: its message is never kept.
    return { ok: false, failure: e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "unreachable" };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, failure: failureOfStatus(response.status) };
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch (e) {
    return { ok: false, failure: e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "shape" };
  }
  return parseUsageAnswer(json, month, today);
}

interface StoredRow {
  tried_at: string;
  failure: UsageFailure | null;
  read_at: string | null;
  through_day: string | null;
  memory_byte_seconds: number | null;
  cpu_seconds: number | null;
  disk_byte_seconds: number | null;
}

const pageUsageOf = (month: string, row: StoredRow): PageUsage => ({
  ...(row.read_at !== null && row.through_day !== null
    ? { usage: { month, throughDay: row.through_day, memoryByteSeconds: row.memory_byte_seconds ?? 0, cpuSeconds: row.cpu_seconds ?? 0, diskByteSeconds: row.disk_byte_seconds ?? 0 }, readAt: row.read_at }
    : {}),
  ...(row.failure !== null ? { failure: row.failure } : {}),
});

async function storeRead(db: D1Database, month: string, read: UsageRead, at: string): Promise<void> {
  if (read.ok) {
    const u = read.usage;
    await db
      .prepare(
        `INSERT INTO cloudflare_usage_reads (month, tried_at, failure, read_at, through_day, memory_byte_seconds, cpu_seconds, disk_byte_seconds)
         VALUES (?1, ?2, NULL, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (month) DO UPDATE SET tried_at = ?2, failure = NULL, read_at = ?2, through_day = ?3,
           memory_byte_seconds = ?4, cpu_seconds = ?5, disk_byte_seconds = ?6`,
      )
      .bind(month, at, u.throughDay, u.memoryByteSeconds, u.cpuSeconds, u.diskByteSeconds)
      .run();
    return;
  }
  // A failure keeps the month's last good figures.
  await db
    .prepare("INSERT INTO cloudflare_usage_reads (month, tried_at, failure) VALUES (?1, ?2, ?3) ON CONFLICT (month) DO UPDATE SET tried_at = ?2, failure = ?3")
    .bind(month, at, read.failure)
    .run();
}

export interface PageUsageDeps extends UsageReadDeps {
  db: D1Database;
}

// One read of the stored row; when it is missing or older than USAGE_TTL_MS,
// one live read and one write. Never throws: a write that fails still shows
// what was read. With the token or account id not set it reads, stores and
// shows nothing of Cloudflare's, not even an earlier read.
export async function cloudflareUsageForPage(deps: PageUsageDeps): Promise<PageUsage> {
  if (!credentials(deps)) return { failure: "not-set" };
  const month = monthOf(deps.now);
  let row: StoredRow | null = null;
  try {
    row = await deps.db.prepare("SELECT tried_at, failure, read_at, through_day, memory_byte_seconds, cpu_seconds, disk_byte_seconds FROM cloudflare_usage_reads WHERE month = ?").bind(month).first<StoredRow>();
  } catch {
    row = null;
  }
  if (row && deps.now.getTime() - Date.parse(row.tried_at) < USAGE_TTL_MS) return pageUsageOf(month, row);
  const read = await readCloudflareUsage(deps);
  const at = deps.now.toISOString();
  try {
    await storeRead(deps.db, month, read, at);
  } catch {
    // Shown all the same; the next view reads again.
  }
  if (read.ok) return { usage: read.usage, readAt: at };
  return { ...(row ? pageUsageOf(month, row) : {}), failure: read.failure };
}

// Cloudflare's sums in the units its prices are in, and the meter's
// readouts use: GiB-hours of memory, vCPU-minutes, GB-hours of disk.
export const cloudflareMemoryGiBHours = (u: CloudflareUsage) => u.memoryByteSeconds / 2 ** 30 / 3600;
export const cloudflareVcpuMinutes = (u: CloudflareUsage) => u.cpuSeconds / 60;
export const cloudflareDiskGBHours = (u: CloudflareUsage) => u.diskByteSeconds / 1e9 / 3600;

// What each failure says on the page.
export const USAGE_FAILURE_TEXT: Record<UsageFailure, string> = {
  "not-set": "the Analytics token or the account id is not set on the Worker",
  timeout: "Cloudflare did not answer in time",
  unreachable: "Cloudflare could not be reached",
  refused: "Cloudflare refused the Analytics token",
  "rate-limited": "Cloudflare asked to slow down",
  error: "Cloudflare answered with an error",
  shape: "Cloudflare's answer was not in the expected form",
};
