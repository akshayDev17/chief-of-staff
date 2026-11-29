// Platform Usage, the owner's own tab (design-v3 10.1, 11.5; T23): only
// non-model running cost, the meter labelled "running it, paid by you to
// Cloudflare", for the signed-in user's own account this month, with its
// breakdown by container size, per day and per job site. Model spend is on
// Models › Usage; another account's meter is only on Admin · Users.
//
//   GET /chief-of-staff/platform-usage
//
// Every figure comes from one read of the account's container_runs rows
// this month (container-runs.ts), summed once (meter.ts sumMeter), so the
// size, day and site tables each add up to the headline. Today is the
// current UTC day's line of the same sums. A container running while the
// page is made is counted up to that moment and marked "running now".
//
// The full screen, with its per-task breakdown and its place in the menu,
// is T50's; this is the readout M3 step 8 opens. Every viewer is the owner
// until invitations bring friends (T45), and friends never get this tab.

import { PLATFORM_USAGE_PATH, USAGE_PATH } from "../paths";
import { CONTROLS_CSS, esc, PAGE_CSS } from "../prices/page";
import { monthStart, nextMonthStart } from "../proxy/ledger";
import { readContainerRuns } from "./container-runs";
import { meterDay, sumMeter, type Meter, type MeterLine } from "./meter";
import { costCell, dayMonth, duration, FIGURE_HEADS, figureCells, hhmm, howItCounts, meterMoney, notMeteredList, READOUT_CSS, runningPill, sizeCell } from "./readout";

export interface PlatformUsageInput {
  meter: Meter;
}

function sizeTable(meter: Meter): string {
  const rows = meter.bySize.length
    ? meter.bySize.map((l) => `<tr><td>${sizeCell(l)}</td>${figureCells(l)}</tr>`).join("\n")
    : `<tr class="empty"><td colspan="6">No container has run for your account this month.</td></tr>`;
  const foot = meter.bySize.length ? `<tfoot><tr><th scope="row">This month</th>${figureCells(meter.total)}</tr></tfoot>` : "";
  return `<div class="tbl-wrap"><table class="meter" aria-labelledby="by-size-h">
<thead><tr><th scope="col">Size</th>${FIGURE_HEADS}</tr></thead>
<tbody>
${rows}
</tbody>${foot}</table></div>`;
}

// A short table, time and cost only; `cell` is each line's first cell.
function shortTable(id: string, label: string, lines: MeterLine[], cell: (l: MeterLine) => string, total: MeterLine): string {
  if (!lines.length) return `<p class="small muted">Nothing yet this month.</p>`;
  const rows = lines.map((l) => `<tr><td>${cell(l)}</td><td class="num">${duration(l.ms)}</td><td class="num">${costCell(l)}</td></tr>`).join("\n");
  return `<div class="tbl-wrap"><table class="meter" aria-labelledby="${id}-h">
<thead><tr><th scope="col">${label}</th><th scope="col" class="num">Time</th><th scope="col" class="num">Cost</th></tr></thead>
<tbody>
${rows}
</tbody><tfoot><tr><th scope="row">This month</th><td class="num">${duration(total.ms)}</td><td class="num">${costCell(total)}</td></tr></tfoot></table></div>`;
}

const siteCell = (l: MeterLine) => (l.key === "none" ? `No job site${runningPill(l)}<span class="u-sub">work tied to no site</span>` : `${esc(l.key)}${runningPill(l)}`);

export function renderPlatformUsagePage({ meter }: PlatformUsageInput): string {
  const today = meterDay(meter, meter.now.slice(0, 10));
  const running = meter.total.running
    ? ` ${meter.total.running === 1 ? "A container is" : `${meter.total.running} containers are`} running now, counted up to ${hhmm(meter.now)}.`
    : "";
  const days = [...meter.byDay].reverse();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Platform Usage · Chief of staff</title>
<style>${PAGE_CSS}${CONTROLS_CSS}${READOUT_CSS}${CSS}</style>
</head>
<body>
<main class="screen">
<h1>Platform Usage</h1>
<section class="card lead" aria-labelledby="meter-h"><h2 id="meter-h">Running it, paid by you to Cloudflare</h2>
<p class="fig"><span class="big">${meterMoney(meter.total.usd)}</span><span class="of">this month</span></p>
<p class="small muted">Your own account's container time since ${dayMonth(meter.from)}, at Cloudflare's prices. ${today.ms ? `Today: ${meterMoney(today.usd)}, ${duration(today.ms)} of container time.` : "Nothing has run today."}${running}</p>
</section>
<section class="card" aria-labelledby="by-size-h"><h2 id="by-size-h">Containers this month</h2>
${sizeTable(meter)}
</section>
<div class="pair">
<section class="card" aria-labelledby="by-day-h"><h2 id="by-day-h">Per day</h2>
${shortTable("by-day", "Day", days, (l) => `${dayMonth(l.key)}${runningPill(l)}`, meter.total)}
</section>
<section class="card" aria-labelledby="by-site-h"><h2 id="by-site-h">Per job site</h2>
${shortTable("by-site", "Site", meter.bySite, siteCell, meter.total)}
</section>
</div>
<section class="card" aria-labelledby="unmetered-h"><h2 id="unmetered-h">Not counted yet</h2>
${notMeteredList()}
</section>
${howItCounts()}
<p class="small muted">Model spend is on <a href="${USAGE_PATH}">Models › Usage</a>: each user pays OpenRouter for their own.</p>
</main>
</body>
</html>`;
}

const CSS = `
.pair { display: grid; grid-template-columns: 1fr; gap: 0 16px; }
@media (min-width: 900px) { .pair { grid-template-columns: 1fr 1fr; } }
`;

export interface PlatformUsageDeps {
  db: D1Database;
  userId: string;
  now: Date;
}

// GET only; scoped to the signed-in user throughout.
export async function handlePlatformUsage({ db, userId, now }: PlatformUsageDeps): Promise<Response> {
  const window = { from: monthStart(now), to: nextMonthStart(now) };
  const meter = sumMeter(await readContainerRuns(db, window, userId), window, now);
  return new Response(renderPlatformUsagePage({ meter }), { headers: { "content-type": "text/html; charset=utf-8" } });
}

export const isPlatformUsagePath = (pathname: string): boolean => pathname === PLATFORM_USAGE_PATH;
