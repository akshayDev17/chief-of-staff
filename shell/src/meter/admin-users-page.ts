// Admin · Users' meter readout (design-v3 10.1, 11.5; T23): every
// account's owner-cost meter this month, the owner's own included, the
// agent image's live checks (containers that belong to no account), and the
// total of all of them, in the units Cloudflare's own figures use, to set
// beside the Containers usage on the Cloudflare dashboard (M3 step 8).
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
// and the total add up.

import { NO_BROWSER_SIZE } from "../agent/container";
import { ADMIN_USERS_PATH, PLATFORM_USAGE_PATH } from "../paths";
import { CONTROLS_CSS, esc, PAGE_CSS } from "../prices/page";
import { monthStart, nextMonthStart } from "../proxy/ledger";
import { readContainerRuns, readImageCheckRuns } from "./container-runs";
import { addLines, meterDay, sumMeter, type ContainerRunRow, type Meter, type MeterLine, type MeterWindow } from "./meter";
import { costCell, dayMonth, duration, FIGURE_HEADS, figureCells, hhmm, howItCounts, meterMoney, NOT_METERED, READOUT_CSS, runningPill } from "./readout";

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
}

const today = (m: Meter) => meterDay(m, m.now.slice(0, 10));

// Today's figure: its own column, or on a phone a line under the row's name.
const todayCell = (l: MeterLine) => `<td class="num wide">${meterMoney(l.usd)}<span class="u-sub">${duration(l.ms)}</span></td>`;
const todayLine = (l: MeterLine) => `<span class="u-sub u-phone">today ${meterMoney(l.usd)}</span>`;

function accountRow(a: AccountMeter, viewerId: string): string {
  const you = a.userId === viewerId ? `<span class="u-sub">you, the owner</span>` : "";
  const day = today(a.meter);
  return `<tr><td>${esc(a.email)}${runningPill(a.meter.total)}${you}${todayLine(day)}</td>${todayCell(day)}${figureCells(a.meter.total)}</tr>`;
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
<style>${PAGE_CSS}${CONTROLS_CSS}${READOUT_CSS}</style>
</head>
<body>
<main class="screen">
<h1>Admin · Users</h1>
<section class="card lead" aria-labelledby="meter-h"><h2 id="meter-h">What every account costs you this month</h2>
<p class="fig"><span class="big">${meterMoney(all.usd)}</span><span class="of">at Cloudflare's prices</span></p>
<p class="small muted">Container time since ${dayMonth(input.from)}, for every account and the agent image's checks, as of ${hhmm(input.now)}. Today: ${meterMoney(allToday.usd)}.</p>
</section>
<section class="card" aria-labelledby="accounts-h"><h2 id="accounts-h">Owner-cost meter, per account</h2>
<div class="tbl-wrap"><table class="meter" aria-labelledby="accounts-h">
<thead><tr><th scope="col">Account</th><th scope="col" class="num wide">Today</th>${FIGURE_HEADS}</tr></thead>
<tbody>
${rows}
<tr class="aside"><td>Image checks<span class="u-sub">the agent image's live checks, no account</span>${todayLine(today(input.imageChecks))}</td>${todayCell(today(input.imageChecks))}${figureCells(checks)}</tr>
</tbody>
<tfoot><tr><th scope="row">Total this month${todayLine(allToday)}</th>${todayCell(allToday)}${figureCells(all)}</tr></tfoot>
</table></div>
<p class="small muted">Your own account per size, per day and per job site is on <a href="${PLATFORM_USAGE_PATH}">Platform Usage</a>. Not counted yet: ${NOT_METERED.map(([what]) => what.toLowerCase()).join(", ")}.</p>
</section>
<section class="card" aria-labelledby="cf-h"><h2 id="cf-h">Beside Cloudflare's figure</h2>
<ul class="small plain">
<li>Compare the Containers usage the Cloudflare dashboard shows for this month, which is the whole Cloudflare account's, with the total row above. Cloudflare's memory and disk should be at or a little under the meter's, which counts from just before each container starts to just after it stops.</li>
<li>Cloudflare's CPU will be lower: it counts busy CPU only, and the meter counts all of it.</li>
<li>The meter's figures are before the monthly amounts Cloudflare includes; Cloudflare's bill takes those off first.</li>
<li>Any other app's containers on the same Cloudflare account are in Cloudflare's figure and not here.</li>
${unfinished}
</ul>
</section>
${howItCounts()}
</main>
</body>
</html>`;
}

export interface AdminUsersDeps {
  db: D1Database;
  viewerId: string;
  now: Date;
}

export async function readAdminUsersInput({ db, viewerId, now }: AdminUsersDeps): Promise<AdminUsersInput> {
  const window: MeterWindow = { from: monthStart(now), to: nextMonthStart(now) };
  const [users, rows, checks] = await Promise.all([
    db.prepare("SELECT id, email FROM users ORDER BY created_at, id").all<{ id: string; email: string }>(),
    readContainerRuns(db, window),
    readImageCheckRuns(db, window, NO_BROWSER_SIZE),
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
  };
}

// GET only.
export async function handleAdminUsers(deps: AdminUsersDeps): Promise<Response> {
  return new Response(renderAdminUsersPage(await readAdminUsersInput(deps)), { headers: { "content-type": "text/html; charset=utf-8" } });
}

export const isAdminUsersPath = (pathname: string): boolean => pathname === ADMIN_USERS_PATH;
