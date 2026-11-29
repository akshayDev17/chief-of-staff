// The owner-cost meter's sums (design-v3 11.5; T23): what one account's
// container runs cost the owner in a window, in dollars at Cloudflare's
// prices (prices.ts), from the account's container_runs rows (migration
// 0015; container-runs.ts writes them).
//
//   sumMeter(rows, window, now) -> Meter     pure: total, per size, per UTC day, per job site
//   meterDay(meter, day) -> MeterLine        one day's line, empty when nothing ran that day
//
// Each row is the time from just before its container started to just after
// it was stopped, or up to `now` while it is still open (a container running
// now). That time is clipped to the window and cut at each UTC midnight, and
// each piece is rounded up to Cloudflare's 10 ms tick and costed at the row's
// size. Every line (the total, each size, each day, each site) is a sum of
// the same pieces, so the lines always add up to the total.
//
// A size with no instance type in the price file is still counted in time,
// and named in `unpricedSizes`; it is never costed as $0.

import { billedMs, containerUse } from "./prices";

// One container_runs row, as the meter reads it.
export interface ContainerRunRow {
  userId: string;
  site: string;
  size: string;
  startedAt: string;
  endedAt: string | null;
}

// The sums for one size, day, site, account, or a whole window.
export interface MeterLine {
  // The size, the day (YYYY-MM-DD, UTC) or the site; "" for a total.
  key: string;
  ms: number;
  memoryGiBSeconds: number;
  vcpuSeconds: number;
  diskGBSeconds: number;
  usd: number;
  // Sizes counted in time here with no price to cost them at.
  unpricedSizes: string[];
  // Container runs still open, counted up to `now`.
  running: number;
}

export interface Meter {
  from: string;
  to: string;
  now: string;
  total: MeterLine;
  bySize: MeterLine[];
  byDay: MeterLine[];
  bySite: MeterLine[];
}

export interface MeterWindow {
  from: Date;
  to: Date;
}

const DAY_MS = 86_400_000;

export const emptyLine = (key = ""): MeterLine => ({ key, ms: 0, memoryGiBSeconds: 0, vcpuSeconds: 0, diskGBSeconds: 0, usd: 0, unpricedSizes: [], running: 0 });

// One row's piece of time within one UTC day.
interface Piece {
  row: ContainerRunRow;
  day: string;
  ms: number;
}

function add(into: MeterLine, piece: Piece): void {
  into.ms += piece.ms;
  const use = containerUse(piece.row.size, piece.ms);
  if (!use) {
    if (!into.unpricedSizes.includes(piece.row.size)) into.unpricedSizes.push(piece.row.size);
    return;
  }
  into.memoryGiBSeconds += use.memoryGiBSeconds;
  into.vcpuSeconds += use.vcpuSeconds;
  into.diskGBSeconds += use.diskGBSeconds;
  into.usd += use.usd;
}

// A row's pieces inside the window, one per UTC day it ran in.
function pieces(row: ContainerRunRow, window: MeterWindow, now: Date): Piece[] {
  const start = Math.max(Date.parse(row.startedAt), window.from.getTime());
  const end = Math.min(row.endedAt === null ? now.getTime() : Date.parse(row.endedAt), window.to.getTime());
  const out: Piece[] = [];
  for (let dayStart = Math.floor(start / DAY_MS) * DAY_MS; dayStart < end; dayStart += DAY_MS) {
    const ms = billedMs(Math.min(end, dayStart + DAY_MS) - Math.max(start, dayStart));
    if (ms > 0) out.push({ row, day: new Date(dayStart).toISOString().slice(0, 10), ms });
  }
  return out;
}

export function sumMeter(rows: readonly ContainerRunRow[], window: MeterWindow, now: Date): Meter {
  const total = emptyLine();
  const lines = { size: new Map<string, MeterLine>(), day: new Map<string, MeterLine>(), site: new Map<string, MeterLine>() };
  const lineFor = (map: Map<string, MeterLine>, key: string) => map.get(key) ?? map.set(key, emptyLine(key)).get(key)!;
  for (const row of rows) {
    const cut = pieces(row, window, now);
    for (const piece of cut) {
      add(total, piece);
      add(lineFor(lines.size, row.size), piece);
      add(lineFor(lines.day, piece.day), piece);
      add(lineFor(lines.site, row.site), piece);
    }
    // A run still open, inside the window, is running now: counted in its
    // size's and site's lines and in the day it is running in.
    if (row.endedAt === null && Date.parse(row.startedAt) < window.to.getTime() && now.getTime() >= window.from.getTime()) {
      total.running += 1;
      lineFor(lines.size, row.size).running += 1;
      lineFor(lines.day, cut.at(-1)?.day ?? now.toISOString().slice(0, 10)).running += 1;
      lineFor(lines.site, row.site).running += 1;
    }
  }
  const ordered = (map: Map<string, MeterLine>) => [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
  return {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    now: now.toISOString(),
    total,
    bySize: ordered(lines.size),
    byDay: ordered(lines.day),
    bySite: ordered(lines.site),
  };
}

export const meterDay = (meter: Meter, day: string): MeterLine => meter.byDay.find((l) => l.key === day) ?? emptyLine(day);

// Lines added together: each account's meter into the total of all of them.
export function addLines(key: string, lines: readonly MeterLine[]): MeterLine {
  const sum = emptyLine(key);
  for (const l of lines) {
    sum.ms += l.ms;
    sum.memoryGiBSeconds += l.memoryGiBSeconds;
    sum.vcpuSeconds += l.vcpuSeconds;
    sum.diskGBSeconds += l.diskGBSeconds;
    sum.usd += l.usd;
    sum.running += l.running;
    for (const s of l.unpricedSizes) if (!sum.unpricedSizes.includes(s)) sum.unpricedSizes.push(s);
  }
  return sum;
}
