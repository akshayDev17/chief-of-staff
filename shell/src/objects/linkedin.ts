// LinkedIn account safety (T26; design-v3 4.3; ADR-015; decision 9's stop
// rule), per account, kept in that user's `Chief` (chief.ts), in the tables
// of its third storage step, LINKEDIN_STEP. Plain functions over the Chief's
// own SQLite; the Chief serves them one request at a time.
//
// - **One sitting at a time.** A sitting is a run that uses the user's
//   LinkedIn browser. `claimSitting` takes the user's one sitting slot for a
//   new run, or says why not: another sitting still runs, the switch is off,
//   a stop is open, or LinkedIn work is paused. The slot is freed when the
//   run ends (`endSitting`, from `Run.finish`/`fail`); a slot whose run has
//   ended without saying so is freed when the next sitting asks (chief.ts).
// - **The LinkedIn switch.** One per user, on until the user turns it off.
//   `pageLoad`, asked before every LinkedIn page load, refuses while it is
//   off, so the sitting in flight stops before its next page load, and no
//   new sitting starts.
// - **The page gate**, `pageLoad`: the one call before every LinkedIn page
//   load. It refuses unless this run holds the sitting, the switch is on, no
//   stop is open and no pause lasts; otherwise it counts the page, by kind, on
//   the sitting's signal row. The page budget (L5, L6; T30) joins it here.
// - **The signals.** One row per sitting in `sittings`: pages by kind, the
//   session's age at the start and whether it was still signed in, the exit
//   check's result, address and place, the browser's version, window size,
//   locale and time zone, the start, the end and the gap since the previous
//   sitting (the local time of day is the start read in the browser's time
//   zone). The outreach and Easy Apply submission counts start empty (M12,
//   M15). Every prompt and warning LinkedIn shows is an event in
//   `linkedin_events`, with the page's own words and a screenshot.
// - **The stop rule.** An event of a challenge kind shown during the agent's
//   own work stops all of the user's LinkedIn work before the next page load:
//   the event is the alert record (its `stop`), naming LinkedIn, the exact
//   words the page showed, and the job page if one was open. How it ends is
//   STOP_RULE's: a security check, captcha or code request ends when the user
//   says it is solved in the remote view, and LinkedIn work then pauses for a
//   day (L19); every other challenge turns the switch off, and LinkedIn work
//   stays off until the user turns it back on. The restart at the lowest caps,
//   and the halved cap after an Easy Apply pause or limit warning, come with
//   the caps (T73, T55). An event during the user's own sign-in is part of
//   signing in: recorded, with nothing stopped.
// - **The learning record.** Each challenge-kind event gets a lesson in
//   `linkedin_lessons`: what preceded it (the signal rows of the sittings
//   before it, the exit address, the local time of day and the action under
//   way). Across accounts, D1's `linkedin_counts` holds counts and kinds only,
//   never a user (migration 0024). `summarizeLearning` is the short "what the
//   accounts taught us" summary for each milestone gate.
//
// The routes a sitting's container reaches these by, on sessions.cos (its
// `Run` object forwards each to its user's Chief, naming its own run, so the
// container cannot name another), JSON bodies:
//   POST /v1/linkedin/page    {kind, url?}            -> 200 {go: true, pages} | 409 {go: false, why}
//   POST /v1/linkedin/signals {session?, exit?, browser?} -> 200 {signals} | 400 | 409
//   POST /v1/linkedin/events  {kind, during, words, url?, jobUrl?, action?, screenshot?}
//                                                     -> 200 {event, stopped} | 400 | 409
// `screenshot` is the page's PNG or JPEG, base64, at most MAX_SCREENSHOT_BYTES;
// the `Run` object seals it into the user's files before the event is
// recorded (run.ts). Every refusal is {error: <reason>} with a 4xx.

import type { StorageStep } from "./storage";

const DAY_SECONDS = 24 * 60 * 60;
// L19: how long LinkedIn work pauses after a security check or captcha the
// user solved in the remote view (design-v3 13.5).
export const L19_PAUSE_SECONDS = 1 * DAY_SECONDS;
// How long a claimed sitting slot is left alone while its run has no record
// yet (its `Run.begin` may be in flight); after that the sitting is lost.
export const SITTING_START_SECONDS = 5 * 60;

// Every kind of page a sitting loads, as the signal row counts them.
export const PAGE_KINDS = ["search", "job", "easy_apply_step", "profile", "messaging", "invitations", "sign_in", "other"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

// Every prompt or warning LinkedIn can show, as the agent's scripts report it.
export const EVENT_KINDS = [
  "security_check",
  "captcha",
  "verification_code",
  "unusual_activity",
  "sign_in_request",
  "easy_apply_pause",
  "limit_warning",
  "restriction",
  "suspension",
  "unexpected_page",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

// When it was shown: in the agent's own work, or while the user signs in by
// hand through the remote view.
export type During = "agent" | "sign_in";

// How a stop ends: `solve`, the user solves it in the remote view and
// LinkedIn then pauses for a day (L19); `switch`, the switch turns off and
// LinkedIn stays off until the user turns it back on.
export type StopKind = "solve" | "switch";

// The stop rule, by kind, for what LinkedIn shows during the agent's own
// work. `null`: recorded, nothing stopped. A sign-in request stops nothing
// here: the signed-out stop and its "sign in needed" alert are T29's. A page
// a script does not expect stops that script, with its screenshot, and not
// the user's other LinkedIn work.
export const STOP_RULE: Record<EventKind, StopKind | null> = {
  security_check: "solve",
  captcha: "solve",
  verification_code: "solve",
  unusual_activity: "switch",
  easy_apply_pause: "switch",
  limit_warning: "switch",
  restriction: "switch",
  suspension: "switch",
  sign_in_request: null,
  unexpected_page: null,
};

// Each kind in the alert's words: "LinkedIn · <name> · all LinkedIn work is stopped".
export const EVENT_NAMES: Record<EventKind, string> = {
  security_check: "security check",
  captcha: "captcha",
  verification_code: "verification code",
  unusual_activity: "unusual activity",
  sign_in_request: "sign-in request",
  easy_apply_pause: "Easy Apply pause",
  limit_warning: "limit warning",
  restriction: "restriction",
  suspension: "suspension",
  unexpected_page: "unexpected page",
};

// A challenge kind: one the stop rule acts on when the agent meets it, and
// the learning record keeps a lesson for whenever it is shown.
export const isChallenge = (kind: EventKind): boolean => STOP_RULE[kind] !== null;

export const alertTitle = (kind: EventKind): string => `LinkedIn · ${EVENT_NAMES[kind]} · all LinkedIn work is stopped`;

export const MAX_WORDS = 4000;
export const MAX_URL = 2000;
export const MAX_ACTION = 200;
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
// How many sittings before a challenge's own its lesson keeps, besides that one.
export const LESSON_SITTINGS = 3;

export class LinkedInRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LinkedInRefusal";
  }
}

// The Chief's third storage step (chief.ts CHIEF_STEPS). Append only, never edit.
export const LINKEDIN_STEP: StorageStep = {
  name: "linkedin safety",
  apply(sql) {
    sql.exec(`CREATE TABLE linkedin (
      only INTEGER PRIMARY KEY CHECK (only = 1),
      switch_on INTEGER NOT NULL CHECK (switch_on IN (0, 1)),
      switch_at TEXT,
      switch_by TEXT CHECK (switch_by IN ('you', 'stop rule')),
      paused_until TEXT,
      paused_why TEXT,
      sitting_run TEXT
    )`);
    sql.exec("INSERT INTO linkedin (only, switch_on) VALUES (1, 1)");
    sql.exec(`CREATE TABLE sittings (
      run_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      ended_how TEXT,
      gap_seconds INTEGER,
      pages TEXT NOT NULL DEFAULT '{}',
      refused TEXT,
      session_age_seconds INTEGER,
      signed_in INTEGER,
      exit_result TEXT,
      exit_address TEXT,
      exit_place TEXT,
      browser_version TEXT,
      window_size TEXT,
      locale TEXT,
      time_zone TEXT,
      outreach_sent INTEGER,
      easy_apply_submitted INTEGER
    )`);
    sql.exec(`CREATE TABLE linkedin_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      during TEXT NOT NULL CHECK (during IN ('agent', 'sign_in')),
      words TEXT NOT NULL,
      page_url TEXT,
      job_url TEXT,
      action TEXT,
      screenshot TEXT,
      screenshot_note TEXT,
      stop TEXT CHECK (stop IN ('solve', 'switch')),
      closed_at TEXT,
      closed_how TEXT
    )`);
    sql.exec(`CREATE TABLE linkedin_lessons (
      event_id INTEGER PRIMARY KEY,
      preceded TEXT NOT NULL
    )`);
  },
};

// ----- reading -----

type StateRow = {
  switch_on: number;
  switch_at: string | null;
  switch_by: "you" | "stop rule" | null;
  paused_until: string | null;
  paused_why: string | null;
  sitting_run: string | null;
};

type SittingRow = {
  run_id: string;
  started_at: string;
  ended_at: string | null;
  ended_how: string | null;
  gap_seconds: number | null;
  pages: string;
  refused: string | null;
  session_age_seconds: number | null;
  signed_in: number | null;
  exit_result: string | null;
  exit_address: string | null;
  exit_place: string | null;
  browser_version: string | null;
  window_size: string | null;
  locale: string | null;
  time_zone: string | null;
  outreach_sent: number | null;
  easy_apply_submitted: number | null;
};

type EventRow = {
  id: number;
  run_id: string;
  at: string;
  kind: EventKind;
  during: During;
  words: string;
  page_url: string | null;
  job_url: string | null;
  action: string | null;
  screenshot: string | null;
  screenshot_note: string | null;
  stop: StopKind | null;
  closed_at: string | null;
  closed_how: string | null;
};

export type PageCounts = Partial<Record<PageKind, number>>;

export interface Sitting {
  runId: string;
  startedAt: string;
  endedAt: string | null;
  endedHow: string | null;
  // Seconds from the previous sitting's end (its start, if it never ended)
  // to this one's start; null for the first.
  gapSeconds: number | null;
  pages: PageCounts;
  // Why the page gate first refused this sitting a page, if it did.
  refused: string | null;
  session: { ageSeconds: number | null; signedIn: boolean | null };
  exit: { result: string | null; address: string | null; place: string | null };
  browser: { version: string | null; windowSize: string | null; locale: string | null; timeZone: string | null };
  // Empty until M12 (outreach) and M15 (Easy Apply submissions).
  outreachSent: number | null;
  easyApplySubmitted: number | null;
}

export interface LinkedInEvent {
  id: number;
  runId: string;
  at: string;
  kind: EventKind;
  during: During;
  words: string;
  pageUrl: string | null;
  jobUrl: string | null;
  action: string | null;
  // The sealed screenshot's key in the user's files, or why there is none.
  screenshot: string | null;
  screenshotNote: string | null;
  // Set when this event stopped the user's LinkedIn work: it is the alert.
  stop: StopKind | null;
  closedAt: string | null;
  closedHow: string | null;
}

export interface Lesson {
  eventId: number;
  preceded: Preceded;
}

// What preceded a challenge, kept with its lesson as it stood then.
export interface Preceded {
  kind: EventKind;
  during: During;
  at: string;
  localTime: string;
  action: string | null;
  exit: { address: string | null; place: string | null };
  sittings: Sitting[];
}

export interface LinkedInState {
  switchOn: boolean;
  switchAt: string | null;
  switchBy: "you" | "stop rule" | null;
  pausedUntil: string | null;
  pausedWhy: string | null;
  // The sitting holding the user's LinkedIn browser, if one does.
  sittingRun: string | null;
  // The alerts still open: each stops all of the user's LinkedIn work.
  stops: LinkedInEvent[];
  // Whether a page may load or a sitting start now, and if not, why.
  allowed: boolean;
  why: string | null;
}

const toSitting = (r: SittingRow): Sitting => ({
  runId: r.run_id,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  endedHow: r.ended_how,
  gapSeconds: r.gap_seconds,
  pages: JSON.parse(r.pages) as PageCounts,
  refused: r.refused,
  session: { ageSeconds: r.session_age_seconds, signedIn: r.signed_in === null ? null : r.signed_in === 1 },
  exit: { result: r.exit_result, address: r.exit_address, place: r.exit_place },
  browser: { version: r.browser_version, windowSize: r.window_size, locale: r.locale, timeZone: r.time_zone },
  outreachSent: r.outreach_sent,
  easyApplySubmitted: r.easy_apply_submitted,
});

const toEvent = (r: EventRow): LinkedInEvent => ({
  id: r.id,
  runId: r.run_id,
  at: r.at,
  kind: r.kind,
  during: r.during,
  words: r.words,
  pageUrl: r.page_url,
  jobUrl: r.job_url,
  action: r.action,
  screenshot: r.screenshot,
  screenshotNote: r.screenshot_note,
  stop: r.stop,
  closedAt: r.closed_at,
  closedHow: r.closed_how,
});

const stateRow = (sql: SqlStorage): StateRow => sql.exec<StateRow>("SELECT switch_on, switch_at, switch_by, paused_until, paused_why, sitting_run FROM linkedin").one();

export const readSitting = (sql: SqlStorage, runId: string): Sitting | undefined => {
  const row = sql.exec<SittingRow>("SELECT * FROM sittings WHERE run_id = ?", runId).toArray()[0];
  return row ? toSitting(row) : undefined;
};

// The user's sittings, newest first.
export const readSittings = (sql: SqlStorage, limit = 1000): Sitting[] =>
  sql.exec<SittingRow>("SELECT * FROM sittings ORDER BY started_at DESC, run_id LIMIT ?", limit).toArray().map(toSitting);

// The user's events, oldest first; one run's, when named.
export const readEvents = (sql: SqlStorage, runId?: string): LinkedInEvent[] =>
  (runId === undefined
    ? sql.exec<EventRow>("SELECT * FROM linkedin_events ORDER BY id")
    : sql.exec<EventRow>("SELECT * FROM linkedin_events WHERE run_id = ? ORDER BY id", runId)
  )
    .toArray()
    .map(toEvent);

export const readEvent = (sql: SqlStorage, id: number): LinkedInEvent | undefined => {
  const row = sql.exec<EventRow>("SELECT * FROM linkedin_events WHERE id = ?", id).toArray()[0];
  return row ? toEvent(row) : undefined;
};

export const readLessons = (sql: SqlStorage): Lesson[] =>
  sql
    .exec<{ event_id: number; preceded: string }>("SELECT event_id, preceded FROM linkedin_lessons ORDER BY event_id")
    .toArray()
    .map((r) => ({ eventId: r.event_id, preceded: JSON.parse(r.preceded) as Preceded }));

const openStops = (sql: SqlStorage): LinkedInEvent[] => sql.exec<EventRow>("SELECT * FROM linkedin_events WHERE stop IS NOT NULL AND closed_at IS NULL ORDER BY id").toArray().map(toEvent);

// Why no LinkedIn page may load and no sitting start now, or null when they
// may. The first reason that holds is the one given.
function blockedBy(state: StateRow, stops: LinkedInEvent[], at: Date): string | null {
  const stop = stops[0];
  if (stop) return `${alertTitle(stop.kind)}: LinkedIn showed “${stop.words}”`;
  if (!state.switch_on) return state.switch_by === "stop rule" ? "the LinkedIn switch is off: the stop rule turned it off" : "the LinkedIn switch is off";
  if (state.paused_until && Date.parse(state.paused_until) > at.getTime()) return `LinkedIn work is paused until ${state.paused_until}${state.paused_why ? `, ${state.paused_why}` : ""}`;
  return null;
}

export function readState(sql: SqlStorage, at: Date): LinkedInState {
  const row = stateRow(sql);
  const stops = openStops(sql);
  const why = blockedBy(row, stops, at);
  return {
    switchOn: row.switch_on === 1,
    switchAt: row.switch_at,
    switchBy: row.switch_by,
    pausedUntil: row.paused_until,
    pausedWhy: row.paused_why,
    sittingRun: row.sitting_run,
    stops,
    allowed: why === null,
    why,
  };
}

// ----- the sitting slot -----

// Takes the user's one sitting slot for `runId`, and opens its signal row.
// Refused, with why, while another sitting holds it (the caller first frees a
// slot whose run has ended, chief.ts), or while LinkedIn work is blocked.
export function claimSitting(sql: SqlStorage, runId: string, at: Date): void {
  const state = stateRow(sql);
  if (state.sitting_run !== null) throw new LinkedInRefusal(409, `a LinkedIn sitting is already running (run ${state.sitting_run}); one sitting at a time uses the LinkedIn browser`);
  const why = blockedBy(state, openStops(sql), at);
  if (why) throw new LinkedInRefusal(409, `no LinkedIn sitting starts: ${why}`);
  const previous = sql.exec<{ started_at: string; ended_at: string | null }>("SELECT started_at, ended_at FROM sittings ORDER BY started_at DESC LIMIT 1").toArray()[0];
  const gap = previous ? Math.max(0, Math.round((at.getTime() - Date.parse(previous.ended_at ?? previous.started_at)) / 1000)) : null;
  sql.exec("UPDATE linkedin SET sitting_run = ?", runId);
  sql.exec("INSERT INTO sittings (run_id, started_at, gap_seconds) VALUES (?, ?, ?)", runId, at.toISOString(), gap);
}

// Undoes a claim whose run was never recorded (its Run object refused it).
export function unclaimSitting(sql: SqlStorage, runId: string): void {
  sql.exec("UPDATE linkedin SET sitting_run = NULL WHERE sitting_run = ?", runId);
  sql.exec("DELETE FROM sittings WHERE run_id = ?", runId);
}

export const sittingHolder = (sql: SqlStorage): string | null => stateRow(sql).sitting_run;

// Ends the run's sitting: closes its signal row and frees the slot. Returns
// the closed row, or undefined when the run is no sitting or ended already.
export function endSitting(sql: SqlStorage, runId: string, how: string, at: Date): Sitting | undefined {
  sql.exec("UPDATE linkedin SET sitting_run = NULL WHERE sitting_run = ?", runId);
  const closed = sql.exec<SittingRow>("UPDATE sittings SET ended_at = ?, ended_how = ? WHERE run_id = ? AND ended_at IS NULL RETURNING *", at.toISOString(), how, runId).toArray()[0];
  return closed ? toSitting(closed) : undefined;
}

// ----- the page gate -----

export type PageAnswer = { go: true; pages: PageCounts } | { go: false; why: string };

// Asked before every LinkedIn page load: refuses unless `runId` holds the
// sitting and LinkedIn work is not blocked; otherwise counts the page on the
// sitting's row. A refusal is kept on the row the first time, as the reason
// the sitting stopped. The page budget (L5, L6; T30) is checked here, before
// the page is counted.
export function pageLoad(sql: SqlStorage, runId: string, kind: PageKind, at: Date): PageAnswer {
  const sitting = sql.exec<SittingRow>("SELECT * FROM sittings WHERE run_id = ?", runId).toArray()[0];
  if (!sitting) return { go: false, why: "this run is not a LinkedIn sitting" };
  const state = stateRow(sql);
  const why = state.sitting_run !== runId ? "this sitting has ended" : blockedBy(state, openStops(sql), at);
  if (why) {
    sql.exec("UPDATE sittings SET refused = COALESCE(refused, ?) WHERE run_id = ?", why, runId);
    return { go: false, why };
  }
  const pages = JSON.parse(sitting.pages) as PageCounts;
  pages[kind] = (pages[kind] ?? 0) + 1;
  sql.exec("UPDATE sittings SET pages = ? WHERE run_id = ?", JSON.stringify(pages), runId);
  return { go: true, pages };
}

// ----- signals -----

export interface SignalReport {
  session?: { ageSeconds: number; signedIn: boolean };
  exit?: { result: string; address?: string; place?: string };
  browser?: { version: string; windowSize: string; locale: string; timeZone: string };
}

const liveSitting = (sql: SqlStorage, runId: string): SittingRow => {
  const row = sql.exec<SittingRow>("SELECT * FROM sittings WHERE run_id = ?", runId).toArray()[0];
  if (!row) throw new LinkedInRefusal(409, "this run is not a LinkedIn sitting");
  if (row.ended_at !== null) throw new LinkedInRefusal(409, "this sitting has ended");
  return row;
};

// Records what the sitting reports of itself on its signal row: the session
// at the start, the exit check, the browser. A part left out is kept as it was.
export function recordSignals(sql: SqlStorage, runId: string, report: SignalReport): Sitting {
  liveSitting(sql, runId);
  if (report.session) sql.exec("UPDATE sittings SET session_age_seconds = ?, signed_in = ? WHERE run_id = ?", report.session.ageSeconds, report.session.signedIn ? 1 : 0, runId);
  if (report.exit) sql.exec("UPDATE sittings SET exit_result = ?, exit_address = ?, exit_place = ? WHERE run_id = ?", report.exit.result, report.exit.address ?? null, report.exit.place ?? null, runId);
  if (report.browser) {
    const b = report.browser;
    sql.exec("UPDATE sittings SET browser_version = ?, window_size = ?, locale = ?, time_zone = ? WHERE run_id = ?", b.version, b.windowSize, b.locale, b.timeZone, runId);
  }
  return readSitting(sql, runId)!;
}

// ----- events and the stop rule -----

export interface EventReport {
  kind: EventKind;
  during: During;
  words: string;
  url?: string;
  jobUrl?: string;
  action?: string;
}

// The local time of day of `iso` in `timeZone` ("14:05 Asia/Kolkata"), or in
// UTC when the time zone is not known.
export function localTime(iso: string, timeZone: string | null): string {
  const zone = timeZone ?? "UTC";
  try {
    const hm = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
    return `${hm} ${zone}`;
  } catch {
    return `${iso.slice(11, 16)} UTC`;
  }
}

// Records what LinkedIn showed, with its screenshot's key or why there is
// none. A challenge kind shown during the agent's own work stops all of the
// user's LinkedIn work in the same write (STOP_RULE): the event is the alert,
// and a `switch` stop turns the switch off. Every challenge kind, during the
// agent's work or the user's sign-in, gets its lesson: what preceded it.
export function recordEvent(sql: SqlStorage, runId: string, report: EventReport, screenshot: { key: string } | { note: string }, at: Date): { event: LinkedInEvent; stopped: boolean } {
  const sitting = liveSitting(sql, runId);
  const stop = report.during === "agent" ? STOP_RULE[report.kind] : null;
  const atIso = at.toISOString();
  const id = sql
    .exec<{ id: number }>(
      "INSERT INTO linkedin_events (run_id, at, kind, during, words, page_url, job_url, action, screenshot, screenshot_note, stop) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      runId,
      atIso,
      report.kind,
      report.during,
      report.words,
      report.url ?? null,
      report.jobUrl ?? null,
      report.action ?? null,
      "key" in screenshot ? screenshot.key : null,
      "note" in screenshot ? screenshot.note : null,
      stop,
    )
    .one().id;
  if (stop === "switch") sql.exec("UPDATE linkedin SET switch_on = 0, switch_at = ?, switch_by = 'stop rule'", atIso);
  if (isChallenge(report.kind)) {
    const before = sql.exec<SittingRow>("SELECT * FROM sittings WHERE started_at <= ? ORDER BY started_at DESC, run_id LIMIT ?", sitting.started_at, LESSON_SITTINGS + 1).toArray().map(toSitting);
    const preceded: Preceded = {
      kind: report.kind,
      during: report.during,
      at: atIso,
      localTime: localTime(atIso, sitting.time_zone),
      action: report.action ?? null,
      exit: { address: sitting.exit_address, place: sitting.exit_place },
      sittings: before,
    };
    sql.exec("INSERT INTO linkedin_lessons (event_id, preceded) VALUES (?, ?)", id, JSON.stringify(preceded));
  }
  return { event: readEvent(sql, id)!, stopped: stop !== null };
}

// The user turns the switch on or off. Turning it on ends every open
// `switch` stop: LinkedIn stays off after one until the user turns it back on.
export function setSwitch(sql: SqlStorage, on: boolean, at: Date): void {
  const atIso = at.toISOString();
  sql.exec("UPDATE linkedin SET switch_on = ?, switch_at = ?, switch_by = 'you'", on ? 1 : 0, atIso);
  if (on) sql.exec("UPDATE linkedin_events SET closed_at = ?, closed_how = 'you turned LinkedIn back on' WHERE stop = 'switch' AND closed_at IS NULL", atIso);
}

// The user solved a security check, captcha or code request in the remote
// view: its alert ends, and LinkedIn work pauses for a day from now (L19).
export function markSolved(sql: SqlStorage, eventId: number, at: Date): LinkedInEvent {
  const event = readEvent(sql, eventId);
  if (!event || event.stop !== "solve") throw new LinkedInRefusal(404, "that is not a security check, captcha or code request that stopped LinkedIn");
  if (event.closedAt !== null) return event;
  const atIso = at.toISOString();
  const until = new Date(at.getTime() + L19_PAUSE_SECONDS * 1000).toISOString();
  sql.exec("UPDATE linkedin_events SET closed_at = ?, closed_how = 'you solved it in the remote view' WHERE id = ?", atIso, eventId);
  const state = stateRow(sql);
  if (!state.paused_until || state.paused_until < until) sql.exec("UPDATE linkedin SET paused_until = ?, paused_why = ?", until, `a day after the ${EVENT_NAMES[event.kind]} you solved`);
  return readEvent(sql, eventId)!;
}

// ----- the container's routes, on sessions.cos -----

const LINKEDIN_PATH = /^\/v1\/linkedin\/(page|signals|events)$/;
export const isLinkedInPath = (pathname: string): boolean => LINKEDIN_PATH.test(pathname);

export interface LinkedInRoutes {
  page(kind: PageKind, url: string | undefined): Promise<PageAnswer>;
  signals(report: SignalReport): Promise<Sitting>;
  event(report: EventReport, screenshot: Uint8Array<ArrayBuffer> | undefined): Promise<{ event: LinkedInEvent; stopped: boolean }>;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const json = (body: unknown, status = 200): Response => Response.json(body, { status });

const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new LinkedInRefusal(400, `${what} is a string of 1 to ${max} characters`);
  return v;
};
const optionalText = (v: unknown, what: string, max: number): string | undefined => (v === undefined || v === null ? undefined : text(v, what, max));

const url = (v: unknown, what: string): string | undefined => {
  const s = optionalText(v, what, MAX_URL);
  if (s === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    throw new LinkedInRefusal(400, `${what} is an http or https address`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new LinkedInRefusal(400, `${what} is an http or https address`);
  return s;
};

const oneOf = <T extends string>(v: unknown, values: readonly T[], what: string): T => {
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw new LinkedInRefusal(400, `${what} is one of ${values.join(", ")}`);
  return v as T;
};

const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export function readSignalReport(body: unknown): SignalReport {
  if (!isObject(body)) throw new LinkedInRefusal(400, "the body is {session?, exit?, browser?}");
  const report: SignalReport = {};
  if (body.session !== undefined) {
    const s = body.session;
    if (!isObject(s) || !Number.isInteger(s.ageSeconds) || (s.ageSeconds as number) < 0 || typeof s.signedIn !== "boolean") throw new LinkedInRefusal(400, "session is {ageSeconds: whole seconds, signedIn: true or false}");
    report.session = { ageSeconds: s.ageSeconds as number, signedIn: s.signedIn };
  }
  if (body.exit !== undefined) {
    const e = body.exit;
    if (!isObject(e)) throw new LinkedInRefusal(400, "exit is {result, address?, place?}");
    report.exit = { result: oneOf(e.result, ["passed", "failed"] as const, "exit.result") };
    const address = optionalText(e.address, "exit.address", 100);
    const place = optionalText(e.place, "exit.place", 200);
    if (address !== undefined) report.exit.address = address;
    if (place !== undefined) report.exit.place = place;
  }
  if (body.browser !== undefined) {
    const b = body.browser;
    if (!isObject(b)) throw new LinkedInRefusal(400, "browser is {version, windowSize, locale, timeZone}");
    const windowSize = text(b.windowSize, "browser.windowSize", 20);
    if (!/^\d{2,5}x\d{2,5}$/.test(windowSize)) throw new LinkedInRefusal(400, "browser.windowSize is <width>x<height>, e.g. 1280x800");
    const timeZone = text(b.timeZone, "browser.timeZone", 64);
    if (!isTimeZone(timeZone)) throw new LinkedInRefusal(400, "browser.timeZone is an IANA time zone, e.g. Asia/Kolkata");
    report.browser = { version: text(b.version, "browser.version", 64), windowSize, locale: text(b.locale, "browser.locale", 35), timeZone };
  }
  if (!report.session && !report.exit && !report.browser) throw new LinkedInRefusal(400, "the body reports at least one of session, exit, browser");
  return report;
}

const decodeBase64 = (s: string): Uint8Array<ArrayBuffer> => {
  let binary: string;
  try {
    binary = atob(s);
  } catch {
    throw new LinkedInRefusal(400, "screenshot is base64");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

// A screenshot's image type from its first bytes, or undefined for anything
// but PNG and JPEG.
export function imageType(bytes: Uint8Array): "png" | "jpg" | undefined {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  return undefined;
}

export function readEventReport(body: unknown): { report: EventReport; screenshot: Uint8Array<ArrayBuffer> | undefined } {
  if (!isObject(body)) throw new LinkedInRefusal(400, "the body is {kind, during, words, url?, jobUrl?, action?, screenshot?}");
  const report: EventReport = {
    kind: oneOf(body.kind, EVENT_KINDS, "kind"),
    during: oneOf(body.during, ["agent", "sign_in"] as const, "during"),
    words: text(body.words, "words, the page's own words,", MAX_WORDS),
  };
  const pageUrl = url(body.url, "url");
  const jobUrl = url(body.jobUrl, "jobUrl");
  const action = optionalText(body.action, "action", MAX_ACTION);
  if (pageUrl !== undefined) report.url = pageUrl;
  if (jobUrl !== undefined) report.jobUrl = jobUrl;
  if (action !== undefined) report.action = action;
  let screenshot: Uint8Array<ArrayBuffer> | undefined;
  if (body.screenshot !== undefined && body.screenshot !== null) {
    if (typeof body.screenshot !== "string") throw new LinkedInRefusal(400, "screenshot is base64");
    screenshot = decodeBase64(body.screenshot);
    if (!screenshot.byteLength || screenshot.byteLength > MAX_SCREENSHOT_BYTES) throw new LinkedInRefusal(400, `a screenshot is 1 to ${MAX_SCREENSHOT_BYTES} bytes`);
    if (!imageType(screenshot)) throw new LinkedInRefusal(400, "a screenshot is a PNG or JPEG");
  }
  return { report, screenshot };
}

async function readBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new LinkedInRefusal(400, "the body is JSON");
  }
}

// The container's requests about its sitting.
export async function handleLinkedInRequest(request: Request, routes: LinkedInRoutes): Promise<Response> {
  try {
    const route = LINKEDIN_PATH.exec(new URL(request.url).pathname)?.[1];
    if (!route) throw new LinkedInRefusal(404, "no such path");
    if (request.method !== "POST") throw new LinkedInRefusal(405, "use POST");
    const body = await readBody(request);
    if (route === "page") {
      if (!isObject(body)) throw new LinkedInRefusal(400, "the body is {kind, url?}");
      const answer = await routes.page(oneOf(body.kind, PAGE_KINDS, "kind"), url(body.url, "url"));
      return json(answer, answer.go ? 200 : 409);
    }
    if (route === "signals") return json({ signals: await routes.signals(readSignalReport(body)) });
    const { report, screenshot } = readEventReport(body);
    return json(await routes.event(report, screenshot));
  } catch (error) {
    if (error instanceof LinkedInRefusal) return json({ error: error.message }, error.status);
    throw error;
  }
}

// ----- the learning record's summary -----

export interface LearningCount {
  what: string;
  count: number;
}

export interface LearningSummary {
  since: string | null;
  sittings: number;
  changed: string[];
  seen: string[];
  caps: string[];
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// Which owner limit a challenge kind points at, for "any cap the owner may
// want lowered" (design-v3 13.5).
const CAP_FOR: Partial<Record<EventKind, string>> = {
  security_check: "L5, LinkedIn pages per day, and L4, sittings per day",
  captcha: "L5, LinkedIn pages per day, and L4, sittings per day",
  verification_code: "L4, sittings per day",
  unusual_activity: "L5, LinkedIn pages per day, and L4, sittings per day",
  easy_apply_pause: "L2, Easy Apply applications per day and the gap between them",
  limit_warning: "L7, people searches and profiles per day, and L5, LinkedIn pages per day",
  restriction: "every LinkedIn limit, L2 to L9",
  suspension: "every LinkedIn limit, L2 to L9",
};

// The short "what the accounts taught us" summary for a milestone gate, from
// one account's record since `since` (every sitting when null): what changed
// between sittings, what was seen, and any cap the owner may want lowered.
// Counts and kinds only; no page's words.
export function summarizeLearning(sittings: Sitting[], events: LinkedInEvent[], since: string | null): LearningSummary {
  const inRange = sittings.filter((s) => since === null || s.startedAt >= since).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const seenEvents = events.filter((e) => since === null || e.at >= since);
  const changed: string[] = [];
  const drift = (what: string, pick: (s: Sitting) => string | null) => {
    const values = [...new Set(inRange.map(pick).filter((v): v is string => v !== null))];
    if (values.length > 1) changed.push(`${what} changed between sittings: ${values.join(" → ")}`);
  };
  drift("Browser version", (s) => s.browser.version);
  drift("Window size", (s) => s.browser.windowSize);
  drift("Locale", (s) => s.browser.locale);
  drift("Time zone", (s) => s.browser.timeZone);
  drift("Exit place", (s) => s.exit.place);
  const seen: string[] = [];
  const pages: PageCounts = {};
  for (const s of inRange) for (const [kind, n] of Object.entries(s.pages)) pages[kind as PageKind] = (pages[kind as PageKind] ?? 0) + (n ?? 0);
  const total = Object.values(pages).reduce((a, n) => a + (n ?? 0), 0);
  seen.push(`${plural(inRange.length, "sitting")}, ${plural(total, "page")} loaded${total ? ` (${Object.entries(pages).map(([k, n]) => `${k.replaceAll("_", " ")} ${n}`).join(", ")})` : ""}`);
  const addresses = new Set(inRange.map((s) => s.exit.address).filter((a) => a !== null));
  if (addresses.size) seen.push(`${plural(addresses.size, "exit address", "exit addresses")} used`);
  const exitFailed = inRange.filter((s) => s.exit.result === "failed").length;
  if (exitFailed) seen.push(`${plural(exitFailed, "exit check")} failed`);
  const signedOut = inRange.filter((s) => s.session.signedIn === false).length;
  if (signedOut) seen.push(`${plural(signedOut, "sitting")} found the session signed out`);
  const ages = inRange.map((s) => s.session.ageSeconds).filter((a): a is number => a !== null);
  if (ages.length) {
    const [low, high] = [Math.round(Math.min(...ages) / 3600), Math.round(Math.max(...ages) / 3600)];
    seen.push(`session age at the start: ${low === high ? plural(low, "hour") : `${low} to ${high} hours`}`);
  }
  const byKind = new Map<string, number>();
  for (const e of seenEvents) {
    const key = `${EVENT_NAMES[e.kind]}${e.during === "sign_in" ? " during your own sign-in" : " during the agent's work"}`;
    byKind.set(key, (byKind.get(key) ?? 0) + 1);
  }
  for (const [what, n] of byKind) seen.push(`${what}: ${n}`);
  if (!seenEvents.length) seen.push("LinkedIn showed no prompt or warning");
  const caps = [...new Set(seenEvents.filter((e) => e.during === "agent" && e.stop !== null).map((e) => CAP_FOR[e.kind]).filter((c): c is string => c !== undefined))].map(
    (c) => `Consider lowering ${c}`,
  );
  if (!caps.length) caps.push("No challenge during the agent's work, so no cap to lower on this evidence");
  return { since, sittings: inRange.length, changed, seen, caps };
}

// The cross-account counts one sitting or event adds to D1's
// linkedin_counts (migration 0024): kinds and counts, never a user.
export function sittingCounts(sitting: Sitting): LearningCount[] {
  return [{ what: "sittings", count: 1 }, ...Object.entries(sitting.pages).map(([kind, n]) => ({ what: `pages:${kind}`, count: n ?? 0 }))];
}

// One cross-account count's key in words: "pages: job", "captcha during a
// sign-in", "stops after a captcha".
export function countName(what: string): string {
  const [part, kind, during] = what.split(":");
  const name = (k: string | undefined) => (k && (EVENT_KINDS as readonly string[]).includes(k) ? EVENT_NAMES[k as EventKind] : (k ?? "").replaceAll("_", " "));
  if (part === "pages") return `pages: ${name(kind)}`;
  if (part === "events") return `${name(kind)} during ${during === "sign_in" ? "a sign-in" : "the agent's work"}`;
  if (part === "stops") return `stops after a ${name(kind)}`;
  return what;
}

export function eventCounts(event: LinkedInEvent): LearningCount[] {
  return [{ what: `events:${event.kind}:${event.during}`, count: 1 }, ...(event.stop ? [{ what: `stops:${event.kind}`, count: 1 }] : [])];
}
