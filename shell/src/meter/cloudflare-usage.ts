// Cloudflare's own Containers usage for the month (design-v3 11.5), read
// from its GraphQL Analytics API so Admin · Users can set it beside the
// owner-cost meter's total (admin-users-page.ts).
//
//   readCloudflareUsage(read) -> UsageRead          one live read per page view, never thrown
//   parseUsageAnswer(json, month, today) -> UsageRead   pure
//
// The dataset is `containersUsageAdaptiveGroups`, which Cloudflare's docs
// name as "the ones to use when estimating your billing costs" and as the
// figures behind the dashboard's usage estimates (Querying Containers
// metrics with GraphQL, dateModified 2026-04-23). Its sums are CPU time in
// seconds and allocated memory and disk in byte-seconds, by UTC day and by
// container application. It has no instance-type dimension, so the
// comparison is on the three resources and what they cost, not per size.
//
// Read only: one POST of one query, with the read-only Analytics token
// (CF_ANALYTICS_TOKEN, a Worker secret) in its Authorization header and the
// account id (CF_ACCOUNT_ID, which the release passes from the production
// environment's CLOUDFLARE_ACCOUNT_ID) as a variable. The token goes into
// that header and nowhere else: a failure is one of the short codes below,
// never a message from Cloudflare or from the runtime, so no page, log or
// route can carry it. Nothing of the read is stored.

export const CLOUDFLARE_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

// How long one live read may take before the page shows the note instead.
export const USAGE_TIMEOUT_MS = 5_000;

export type UsageFailure = "not-set" | "timeout" | "unreachable" | "refused" | "rate-limited" | "error" | "shape";

// Container usage in Cloudflare's units.
export interface ContainerSums {
  memoryByteSeconds: number;
  cpuSeconds: number;
  diskByteSeconds: number;
}

// Cloudflare's sums for the month, from the 1st to `throughDay` (UTC days):
// the whole account's, and each container application's, by its id ("" when
// Cloudflare names none).
export interface CloudflareUsage extends ContainerSums {
  month: string;
  throughDay: string;
  byApplication: Record<string, ContainerSums>;
}

export type UsageRead = { ok: true; usage: CloudflareUsage } | { ok: false; failure: UsageFailure };

const day = (d: Date) => d.toISOString().slice(0, 10);
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

// The documented query (the docs' own, without txBytes), grouped by day and
// by the documented `applicationId` dimension ("The Containers application
// the instance belongs to"), so the real app's, the sandbox's and any other
// app's containers are told apart. The month's UTC days are written into it:
// dates the app makes itself, never input. 31 days of up to 32 applications
// each fit in one answer.
export const usageQuery = (month: string, today: string): string =>
  `query ContainersUsage($accountTag: String) { viewer { accounts(filter: {accountTag: $accountTag}) { containersUsageAdaptiveGroups(limit: 1000, filter: {date_geq: "${month}-01", date_leq: "${today}"}, orderBy: [date_ASC]) { dimensions { date applicationId } sum { cpuTimeSec allocatedMemory allocatedDisk } } } } }`;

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
  const usage: CloudflareUsage = { month, throughDay: today, memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0, byApplication: {} };
  for (const g of groups) {
    if (!isRecord(g) || !isRecord(g.sum)) return { ok: false, failure: "shape" };
    const [memory, cpu, disk] = [sumField(g.sum, "allocatedMemory"), sumField(g.sum, "cpuTimeSec"), sumField(g.sum, "allocatedDisk")];
    if (memory === undefined || cpu === undefined || disk === undefined) return { ok: false, failure: "shape" };
    const id = isRecord(g.dimensions) && typeof g.dimensions.applicationId === "string" ? g.dimensions.applicationId : "";
    const app = (usage.byApplication[id] ??= { memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0 });
    for (const sums of [usage, app]) {
      sums.memoryByteSeconds += memory;
      sums.cpuSeconds += cpu;
      sums.diskByteSeconds += disk;
    }
  }
  return { ok: true, usage };
}

// Which Cloudflare container application is whose, as each release tells the
// Worker in CONTAINER_APPLICATIONS (scripts/container-applications.mjs):
// `<application id>=<role>` pairs, comma-separated. `this` is this Worker's
// own; `sandbox` is the sandbox's (README "The sandbox"). Undefined when it
// is not set, not in that form, or names no `this`: then the Worker cannot
// tell its own containers from the rest.
export type ApplicationRole = "this" | "sandbox";
const ROLES: readonly string[] = ["this", "sandbox"];

// One application id in the one form both sides are compared in: without
// dashes. Cloudflare writes the same id two ways (2026-11-30): `wrangler
// containers list`, which the release's map is read from, gives 32 lowercase
// hex digits, and the Analytics API's applicationId gives the same digits as
// a dashed UUID.
export const applicationKey = (id: string): string => id.replaceAll("-", "");

// The roles are keyed by applicationKey.
export function readContainerApplications(value: string | undefined): Map<string, ApplicationRole> | undefined {
  const pairs = (value ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const roles = new Map<string, ApplicationRole>();
  for (const pair of pairs) {
    const match = /^([A-Za-z0-9-]+)=([a-z]+)$/.exec(pair);
    if (!match || !ROLES.includes(match[2]!)) return undefined;
    roles.set(applicationKey(match[1]!), match[2] as ApplicationRole);
  }
  return [...roles.values()].includes("this") ? roles : undefined;
}

// The month's usage split by whose it is: this app's own, the sandbox's,
// and every other application on the account (`other`), so
// each sits on its own line and none hides in another's.
export type UsageLine = ApplicationRole | "other";

export function usageByRole(usage: CloudflareUsage, roles: Map<string, ApplicationRole>): Record<UsageLine, ContainerSums> {
  const lines: Record<UsageLine, ContainerSums> = {
    this: { memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0 },
    sandbox: { memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0 },
    other: { memoryByteSeconds: 0, cpuSeconds: 0, diskByteSeconds: 0 },
  };
  for (const [id, sums] of Object.entries(usage.byApplication)) {
    const line = lines[roles.get(applicationKey(id)) ?? "other"];
    line.memoryByteSeconds += sums.memoryByteSeconds;
    line.cpuSeconds += sums.cpuSeconds;
    line.diskByteSeconds += sums.diskByteSeconds;
  }
  return lines;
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

// Cloudflare's sums in the units its prices are in, and the meter's
// readouts use: GiB-hours of memory, vCPU-minutes, GB-hours of disk.
export const cloudflareMemoryGiBHours = (u: ContainerSums) => u.memoryByteSeconds / 2 ** 30 / 3600;
export const cloudflareVcpuMinutes = (u: ContainerSums) => u.cpuSeconds / 60;
export const cloudflareDiskGBHours = (u: ContainerSums) => u.diskByteSeconds / 1e9 / 3600;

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
