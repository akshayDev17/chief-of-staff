// What both meter readouts share (design-v3 10.1, 11.5; T23): the figures'
// formats, the container table, how the meter counts, what it does not
// count yet, and the styles. Platform Usage (platform-usage-page.ts) shows
// the owner's own meter; Admin · Users (admin-users-page.ts) every
// account's, and their total beside Cloudflare's own figures.
//
// Container costs are fractions of a cent a step, so every figure keeps four
// decimals below a dollar: the readout is compared with Cloudflare's own
// figures, and "under $0.01" would hide them.

import { esc } from "../prices/page";
import type { MeterLine } from "./meter";
import { CLOUDFLARE_PRICES, instanceType } from "./prices";

export const meterMoney = (usd: number): string => {
  if (usd <= 0) return "$0.00";
  if (usd < 0.0001) return "under $0.0001";
  return `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
};

// A resource figure in Cloudflare's own units (GiB-hours, vCPU-minutes, GB-hours).
export const units = (n: number): string => {
  if (n <= 0) return "0";
  if (n < 0.0001) return "under 0.0001";
  return n < 1 ? n.toFixed(4) : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export function duration(ms: number): string {
  if (ms <= 0) return "0 s";
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const s = Math.floor(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} min`;
}

// The three resources of a line, in the units Cloudflare's pricing page
// states its monthly included amounts in.
export const memoryGiBHours = (l: MeterLine) => l.memoryGiBSeconds / 3600;
export const vcpuMinutes = (l: MeterLine) => l.vcpuSeconds / 60;
export const diskGBHours = (l: MeterLine) => l.diskGBSeconds / 3600;

export const dayMonth = (iso: string): string => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
export const hhmm = (iso: string): string => `${iso.slice(11, 16)} UTC`;

export const runningPill = (l: MeterLine): string => (l.running ? ` <span class="pill run">${l.running === 1 ? "running now" : `${l.running} running now`}</span>` : "");

export function costCell(l: MeterLine): string {
  const unpriced = l.unpricedSizes.length ? `<span class="u-sub">plus ${l.unpricedSizes.map(esc).join(", ")}, which has no price</span>` : "";
  return `${l.usd > 0 ? meterMoney(l.usd) : `<span class="muted">${meterMoney(l.usd)}</span>`}${unpriced}`;
}

// The cells after a row's first: time, the three resources and the cost.
// The resources are hidden on a phone, where the first cell's sub-line says
// the time instead.
export const figureCells = (l: MeterLine): string =>
  `<td class="num">${duration(l.ms)}</td><td class="num wide">${units(memoryGiBHours(l))}</td><td class="num wide">${units(vcpuMinutes(l))}</td><td class="num wide">${units(diskGBHours(l))}</td><td class="num">${costCell(l)}</td>`;

export const FIGURE_HEADS = `<th scope="col" class="num">Time</th><th scope="col" class="num wide">Memory, GiB-hours</th><th scope="col" class="num wide">CPU, vCPU-minutes</th><th scope="col" class="num wide">Disk, GB-hours</th><th scope="col" class="num">Cost</th>`;

// A size's cell: its name, "running now" beside it, and its CPU, memory and
// disk under it.
export const sizeCell = (l: MeterLine): string => {
  const type = instanceType(l.key);
  return `${esc(l.key)}${runningPill(l)}${type ? `<span class="u-sub">${esc(type.as)}</span>` : ""}`;
};

const link = (href: string, text: string) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
// A per-second rate in full, never in exponent form: 0.00000007, not 7e-8.
const rate = (usd: number) => `$${usd.toFixed(12).replace(/0+$/, "")}`;

// How the meter counts, with the prices it uses and where they come from.
export function howItCounts(): string {
  const { rates, instanceTypes, read } = CLOUDFLARE_PRICES;
  const inc = rates.includedMonthly;
  return `<details class="more"><summary>How the meter counts</summary><ul class="small">
<li>From the app's own record of each container a run's step starts: from just before it starts to just after it is stopped. A container still running is counted up to the moment this page was made.</li>
<li>At Cloudflare's prices, read on ${dayMonth(read)} from ${link(rates.source, "Cloudflare's Containers pricing page")} (updated ${dayMonth(rates.pageUpdated)}): ${rate(rates.usdPerGiBSecond)} per GiB-second of memory, ${rate(rates.usdPerVcpuSecond)} per vCPU-second and ${rate(rates.usdPerGBSecond)} per GB-second of disk. Each size's CPU, memory and disk are from ${link(instanceTypes.source, "its instance types table")} (updated ${dayMonth(instanceTypes.pageUpdated)}).</li>
<li>Memory and disk at the size's full amount, as Cloudflare bills them. CPU as if busy the whole time, though Cloudflare bills only busy CPU, so the meter counts more than Cloudflare bills, never less.</li>
<li>Every ${rates.billedEveryMs} ms begun counts in full, as Cloudflare bills.</li>
<li>At the full rate. Cloudflare includes ${inc.memoryGiBHours} GiB-hours of memory, ${inc.vcpuMinutes} vCPU-minutes and ${inc.diskGBHours} GB-hours of disk a month for the whole Cloudflare account, and the owner's own runs use them first, so no account's meter takes them off.</li>
<li>Days are UTC days. A container running at midnight counts on both days.</li>
</ul></details>`;
}

// What the owner pays for that the meter does not count yet, each with the
// ticket that meters it (design-v3 11.5: container, browser, storage and mail).
export const NOT_METERED = [
  ["Reader browser", "No run uses the reader browser yet. Its time is added from each call's <code>X-Browser-Ms-Used</code> when company research uses it (T80)."],
  ["Storage", "No user's files are stored at Cloudflare yet. Storage is metered with the storage quota (T70)."],
  ["Mail", "The app sends no mail yet. Its mail goes only to each user's own verified address, which Cloudflare does not charge for."],
] as const;

export const notMeteredList = (): string => `<ul class="small plain">${NOT_METERED.map(([what, why]) => `<li><b>${what}.</b> ${why}</li>`).join("")}</ul>`;

export const READOUT_CSS = `
.card { border-color: color-mix(in oklab, var(--line) 50%, var(--card)); }
.card h2 { margin: 12px 0 8px; }
.lead .fig { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; margin: 0; font-variant-numeric: tabular-nums; }
.lead .big { font-size: 2rem; line-height: 1.15; font-weight: 600; }
.lead .of { font-size: 1.1rem; color: var(--muted); }
.lead .fig + .small { margin: 2px 0 0; }
.lead p.small { margin: 6px 0 0; }
.tbl-wrap { border: 0; background: transparent; }
table.meter { table-layout: auto; }
table.meter th, table.meter td { padding: 8px 6px; }
table.meter th:first-child, table.meter td:first-child { padding-left: 0; }
table.meter th:last-child, table.meter td:last-child { padding-right: 0; }
table.meter .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
table.meter tbody tr:last-child td { border-bottom: 0; }
table.meter tfoot th, table.meter tfoot td { border-top: 1px solid var(--line); border-bottom: 0; font-weight: 600; font-size: .9rem; color: var(--text); }
table.meter tr.empty td { color: var(--muted); }
table.meter tr.aside td, table.meter tr.aside th { color: var(--muted); }
.u-sub { display: block; font-size: .8rem; color: var(--muted); font-weight: 400; overflow-wrap: anywhere; white-space: normal; }
table.meter .num .u-sub { white-space: nowrap; }
.u-phone { display: none; }
.pill { white-space: nowrap; }
.pill.run { background: var(--ok-soft); color: var(--ok); }
.screen > details.more { margin: 16px 0 0; }
.screen > details.more + p { margin: 12px 0 0; }
ul.plain { margin: 4px 0 0; padding-left: 20px; }
ul.plain li + li { margin-top: 4px; }
details.more ul { margin: 4px 0 0; padding-left: 20px; }
details.more li + li { margin-top: 4px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .8rem; }
@media (max-width: 639px) {
  table.meter .wide { display: none; }
  table.meter .num .u-sub { white-space: normal; }
  .u-phone { display: block; }
}
`;
