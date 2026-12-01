// Admin · Users' meter readout (design-v3 10.1, 11.5; T23): every
// account's owner-cost meter this month, the owner's own included, the
// agent image's live checks (containers that belong to no account), and the
// total of all of them, in the units Cloudflare's own figures use, set
// beside Cloudflare's own Containers usage for the month, read from its
// GraphQL Analytics API (cloudflare-usage.ts), and the gap between them.
//
//   GET /chief-of-staff/admin/users
//
// Counts and costs only, never anything a user stored (design-v3 11.4). The
// rest of Admin · Users, each user's state, caps, pause and remove and the
// Invites, comes with T50, T53 and T61. Owner only: every viewer is the
// owner until invitations bring friends (T45), which gate it by tier.
//
// One read of every container_runs row this month and one of the image
// checks, each account summed on its own (meter.ts sumMeter), so each row
// and the total add up; and one live read of Cloudflare's figures per view
// (cloudflare-usage.ts), which writes nothing. A Cloudflare read that fails
// is a short note on the page, never an error.

import { adminHead } from "../admin-tabs";
import { NO_BROWSER_SIZE } from "../agent/container";
import { ADMIN_USERS_PATH, PLATFORM_USAGE_PATH } from "../paths";
import { CONTROLS_CSS, esc, PAGE_CSS } from "../prices/page";
import { TITLE_ROW_STYLE } from "../providers/page-style";
import { monthStart, nextMonthStart } from "../proxy/ledger";
import {
  cloudflareDiskGBHours,
  cloudflareMemoryGiBHours,
  cloudflareVcpuMinutes,
  readCloudflareUsage,
  readContainerApplications,
  USAGE_FAILURE_TEXT,
  usageByRole,
  type ApplicationRole,
  type ContainerSums,
  type UsageRead,
  type UsageReadDeps,
} from "./cloudflare-usage";
import { readContainerRuns, readImageCheckRuns } from "./container-runs";
import { addLines, meterDay, sumMeter, type ContainerRunRow, type Meter, type MeterLine, type MeterWindow } from "./meter";
import { CLOUDFLARE_PRICES } from "./prices";
import { dayMonth, diskGBHours, duration, FIGURE_HEADS, figureCells, hhmm, howItCounts, memoryGiBHours, meterMoney, NOT_METERED, READOUT_CSS, runningPill, units, vcpuMinutes } from "./readout";

export interface AccountMeter {
  userId: string;
  email: string;
  meter: Meter;
}

export interface AdminUsersInput {
  now: string;
  from: string;
  viewerId: string;
  accounts: AccountMeter[];
  imageChecks: Meter;
  unfinishedChecks: number;
  cloudflare: UsageRead;
  // Whose each Cloudflare container application is (CONTAINER_APPLICATIONS),
  // or undefined when this Worker version was not told.
  applications: Map<string, ApplicationRole> | undefined;
}

const today = (m: Meter) => meterDay(m, m.now.slice(0, 10));

// Today's figure: its own column, or on a phone a line under the row's name.
const todayCell = (l: MeterLine) => `<td class="num wide">${meterMoney(l.usd)}<span class="u-sub">${duration(l.ms)}</span></td>`;
const todayLine = (l: MeterLine) => `<span class="u-sub u-phone">today ${meterMoney(l.usd)}</span>`;

// An email may break onto a next line just after its "@" and just before a
// "." or "+", in the name or the domain, so a long address fits a phone's
// table (ACCOUNTS_CSS).
const emailText = (email: string): string => esc(email).replaceAll("@", "@<wbr>").replace(/[.+]/g, "<wbr>$&");

function accountRow(a: AccountMeter, viewerId: string): string {
  const you = a.userId === viewerId ? `<span class="u-sub">you, the owner</span>` : "";
  const day = today(a.meter);
  return `<tr><td>${emailText(a.email)}${runningPill(a.meter.total)}${you}${todayLine(day)}</td>${todayCell(day)}${figureCells(a.meter.total)}</tr>`;
}

// Cloudflare's figures in dollars at the same rates the meter uses.
function cloudflareUsd(u: ContainerSums): number {
  const { usdPerGiBSecond, usdPerVcpuSecond, usdPerGBSecond } = CLOUDFLARE_PRICES.rates;
  return cloudflareMemoryGiBHours(u) * 3600 * usdPerGiBSecond + u.cpuSeconds * usdPerVcpuSecond + cloudflareDiskGBHours(u) * 3600 * usdPerGBSecond;
}

// Each resource's name reads as the row's text, as an account's does above.
const CF_CSS = `
table.meter.cf tbody th { font-size: inherit; font-weight: 400; color: var(--text); }
table.meter.cf tbody tr:last-child th { border-bottom: 0; }
table.meter.cf .u-sub.unit { white-space: nowrap; }
.tbl-wrap + ul.plain { margin-top: 12px; }
.tbl-wrap + .tbl-wrap { margin-top: 20px; }
`;

// On a phone the owner-cost table keeps Account, Time and Cost. Numbers and
// their units never wrap (READOUT_CSS), and an email used to have no break
// point, so a long address made the table a few pixels wider than the card
// and clipped Cost. There the email breaks at the points emailText gives it,
// and only as a last resort inside a single segment wider than the column
// ("anywhere", since "break-word" would still count that segment's whole
// width toward the table's). The account's text is a touch smaller and the
// gaps between columns tighter, so the columns fit with every figure whole.
const ACCOUNTS_CSS = `
@media (max-width: 639px) {
  table.meter.accounts tbody td:first-child { font-size: .85rem; overflow-wrap: anywhere; }
  table.meter.accounts th:not(:first-child), table.meter.accounts td:not(:first-child) { padding-left: 4px; }
  table.meter.accounts th:not(:last-child), table.meter.accounts td:not(:last-child) { padding-right: 4px; }
}
`;

// The meter minus Cloudflare, signed; "about 0" below the readout's smallest figure.
const gap = (n: number, show: (n: number) => string): string => (Math.abs(n) < 0.0001 ? "about 0" : `${n > 0 ? "+" : "−"}${show(Math.abs(n))}`);

// The rest of the account's container usage, each on its own line, so the
// sandbox's spend (README "The sandbox") never hides in this app's figures.
// The sandbox's line is always shown, $0 included; other apps only when
// they used anything.
function elsewhere(lines: Record<"sandbox" | "other", ContainerSums>): string {
  const used = (s: ContainerSums) => s.memoryByteSeconds + s.cpuSeconds + s.diskByteSeconds > 0;
  const shown: [string, ContainerSums][] = [
    ["Sandbox", lines.sandbox],
    ...(used(lines.other) ? [["Other apps on the account", lines.other] as [string, ContainerSums]] : []),
  ];
  const row = ([name, s]: [string, ContainerSums]) =>
    `<tr><th scope="row">${name}<span class="u-sub">${units(cloudflareMemoryGiBHours(s))} GiB-hours · ${units(cloudflareVcpuMinutes(s))} vCPU-minutes · ${units(cloudflareDiskGBHours(s))} GB-hours</span></th><td class="num">${meterMoney(cloudflareUsd(s))}</td></tr>`;
  return `<div class="tbl-wrap"><table class="meter cf" aria-labelledby="cf-else-h">
<thead><tr><th scope="col" id="cf-else-h">Not this app's, not in the meter</th><th scope="col" class="num">Cloudflare</th></tr></thead>
<tbody>
${shown.map(row).join("\n")}
</tbody>
</table></div>`;
}

// The meter's total beside Cloudflare's own figures for the month, or a
// short note when Cloudflare's have not been read. With the release's map of
// container applications, the meter is set beside this app's own containers
// only, and the rest of the account sits on its own lines below.
function besideCloudflare(all: MeterLine, cf: UsageRead, unfinished: string, roles: Map<string, ApplicationRole> | undefined): string {
  let body: string;
  if (cf.ok) {
    const u = cf.usage;
    const lines = roles ? usageByRole(u, roles) : undefined;
    const theirs = lines?.this ?? u;
    // Each resource, its unit on the line under it, so a phone never breaks the unit.
    const rows: [string, string, number, number, (n: number) => string][] = [
      ["Memory", "GiB-hours", memoryGiBHours(all), cloudflareMemoryGiBHours(theirs), units],
      ["CPU", "vCPU-minutes", vcpuMinutes(all), cloudflareVcpuMinutes(theirs), units],
      ["Disk", "GB-hours", diskGBHours(all), cloudflareDiskGBHours(theirs), units],
      ["Cost", "at Cloudflare's prices", all.usd, cloudflareUsd(theirs), meterMoney],
    ];
    const days = `${dayMonth(`${u.month}-01`)} to ${dayMonth(u.throughDay)} (UTC days)`;
    const caption = lines
      ? `Cloudflare's Containers usage for this app's own containers, ${days}.`
      : `Cloudflare's Containers usage for the whole Cloudflare account, ${days}. This version of the app was not told which of the account's containers are its own, so the sandbox's are in these figures.`;
    body = `<p class="small muted">${caption}</p>
<div class="tbl-wrap"><table class="meter cf" aria-labelledby="cf-h">
<thead><tr><th scope="col">This month</th><th scope="col" class="num">Meter</th><th scope="col" class="num">Cloudflare</th><th scope="col" class="num">Gap<span class="u-sub">meter − Cloudflare</span></th></tr></thead>
<tbody>
${rows.map(([what, unit, meter, theirs, show]) => `<tr><th scope="row">${what}<span class="u-sub${unit.includes(" ") ? "" : " unit"}">${unit}</span></th><td class="num">${show(meter)}</td><td class="num">${show(theirs)}</td><td class="num">${gap(meter - theirs, show)}</td></tr>`).join("\n")}
</tbody>
</table></div>
${lines ? elsewhere(lines) : ""}`;
  } else {
    body = `<p class="small">Cloudflare's figures could not be read: ${USAGE_FAILURE_TEXT[cf.failure]}. Compare the total above with the Containers usage on the Cloudflare dashboard.</p>`;
  }
  return `<section class="card" aria-labelledby="cf-h"><h2 id="cf-h">Beside Cloudflare's figures</h2>
${body}
<ul class="small plain">
<li>Memory and disk: Cloudflare's should be at or a little under the meter's, which counts from just before each container starts to just after it stops.</li>
<li>CPU: Cloudflare's will be lower. It counts busy CPU only, and the meter counts all of it.</li>
<li>Both are before the monthly amounts Cloudflare includes, which its bill takes off first.</li>
<li>Cloudflare's figures are its analytics, not its invoice.</li>
${unfinished}
</ul>
</section>`;
}

export function renderAdminUsersPage(input: AdminUsersInput): string {
  const own = input.accounts.filter((a) => a.userId === input.viewerId);
  const others = input.accounts.filter((a) => a.userId !== input.viewerId).sort((a, b) => a.email.localeCompare(b.email));
  const accounts = [...own, ...others];
  const checks = input.imageChecks.total;
  const all = addLines("", [...accounts.map((a) => a.meter.total), checks]);
  const allToday = addLines("", [...accounts.map((a) => today(a.meter)), today(input.imageChecks)]);
  const unfinished = input.unfinishedChecks
    ? `<li>${input.unfinishedChecks === 1 ? "One image check this month has" : `${input.unfinishedChecks} image checks this month have`} not finished, either still running or stopped mid-check, so ${input.unfinishedChecks === 1 ? "its" : "their"} time is not in the total; Cloudflare's figure includes it.</li>`
    : "";
  const rows = accounts.length ? accounts.map((a) => accountRow(a, input.viewerId)).join("\n") : `<tr class="empty"><td colspan="7">No accounts yet.</td></tr>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin · Users · Chief of staff</title>
<style>${PAGE_CSS}${CONTROLS_CSS}${READOUT_CSS}${CF_CSS}${ACCOUNTS_CSS}${TITLE_ROW_STYLE}</style>
</head>
<body>
<main class="screen">
${adminHead(ADMIN_USERS_PATH)}
<section class="card lead" aria-labelledby="meter-h"><h2 id="meter-h">What every account costs you this month</h2>
<p class="fig"><span class="big">${meterMoney(all.usd)}</span><span class="of">at Cloudflare's prices</span></p>
<p class="small muted">Container time since ${dayMonth(input.from)}, for every account and the agent image's checks, as of ${hhmm(input.now)}. Today: ${meterMoney(allToday.usd)}.</p>
</section>
<section class="card" aria-labelledby="accounts-h"><h2 id="accounts-h">Owner-cost meter, per account</h2>
<div class="tbl-wrap"><table class="meter accounts" aria-labelledby="accounts-h">
<thead><tr><th scope="col">Account</th><th scope="col" class="num wide">Today</th>${FIGURE_HEADS}</tr></thead>
<tbody>
${rows}
<tr class="aside"><td>Image checks<span class="u-sub">the agent image's live checks, no account</span>${todayLine(today(input.imageChecks))}</td>${todayCell(today(input.imageChecks))}${figureCells(checks)}</tr>
</tbody>
<tfoot><tr><th scope="row">Total this month${todayLine(allToday)}</th>${todayCell(allToday)}${figureCells(all)}</tr></tfoot>
</table></div>
<p class="small muted">Your own account per size, per day and per job site is on <a href="${PLATFORM_USAGE_PATH}">Platform Usage</a>. Not counted yet: ${NOT_METERED.map(([what]) => what.toLowerCase()).join(", ")}.</p>
</section>
${besideCloudflare(all, input.cloudflare, unfinished, input.applications)}
${howItCounts()}
</main>
</body>
</html>`;
}

export interface AdminUsersDeps {
  db: D1Database;
  viewerId: string;
  now: Date;
  cloudflare: Omit<UsageReadDeps, "now">;
  // The Worker variable CONTAINER_APPLICATIONS, as the release set it, if it did.
  applications?: string;
}

export async function readAdminUsersInput({ db, viewerId, now, cloudflare, applications }: AdminUsersDeps): Promise<AdminUsersInput> {
  const window: MeterWindow = { from: monthStart(now), to: nextMonthStart(now) };
  const [users, rows, checks, cf] = await Promise.all([
    db.prepare("SELECT id, email FROM users ORDER BY created_at, id").all<{ id: string; email: string }>(),
    readContainerRuns(db, window),
    readImageCheckRuns(db, window, NO_BROWSER_SIZE),
    readCloudflareUsage({ now, ...cloudflare }),
  ]);
  const byUser = new Map<string, ContainerRunRow[]>();
  for (const r of rows) (byUser.get(r.userId) ?? byUser.set(r.userId, []).get(r.userId)!).push(r);
  return {
    now: now.toISOString(),
    from: window.from.toISOString(),
    viewerId,
    accounts: users.results.map((u) => ({ userId: u.id, email: u.email, meter: sumMeter(byUser.get(u.id) ?? [], window, now) })),
    imageChecks: sumMeter(checks.rows, window, now),
    unfinishedChecks: checks.unfinished,
    cloudflare: cf,
    applications: readContainerApplications(applications),
  };
}

// GET only.
export async function handleAdminUsers(deps: AdminUsersDeps): Promise<Response> {
  return new Response(renderAdminUsersPage(await readAdminUsersInput(deps)), { headers: { "content-type": "text/html; charset=utf-8" } });
}

export const isAdminUsersPath = (pathname: string): boolean => pathname === ADMIN_USERS_PATH;
