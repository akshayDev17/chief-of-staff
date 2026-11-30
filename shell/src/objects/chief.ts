// The `Chief` object (design-v3 2.4, 11.2): one per user, named by the
// user's id. It is where that user's runs start: it names each run, keeps the
// user's list of runs, and records the run in its own `Run` object. One
// Chief per user, handling one request at a time, is where the user's caps,
// switches and schedule go as their tickets build them (T54), each as a
// storage step of its own (storage.ts). The caps count against the
// owner-cost meter, which is D1's container_runs (src/meter/).
//
// It keeps the user's waiting list (T22): every open waiting record of the
// user's runs, listed by the run when the record opens and taken off when it
// closes (run.ts). A mail for the user, from any source (src/mail/match.ts),
// is handed here (`handMail`) and given to the oldest waiting run that
// expects it; the run's own record decides, so an entry left on the list
// after its record closed only answers closed, and is dropped. A run that
// does not answer at all (its object failed, or was reset by a deploy) keeps
// its entry, so the next mail can still wake it.
//
// It keeps the user's LinkedIn account safety (T26; linkedin.ts, whose
// header is the contract): one sitting at a time, the LinkedIn switch, the
// page gate asked before every LinkedIn page load, the signals of every
// sitting, the stop rule and the learning record. Its one-request-at-a-time
// turn is what makes "one sitting at a time" hold: a sitting's slot is taken
// in the same synchronous write that checks it is free.
//
// It keeps the user's own locale and time zone for their browser (T27;
// design-v3 4.3: "the same browser version, window size, locale and time zone
// every time"). They are taken once, from the user's own browser, the first
// time the user opens the remote view (src/objects/run.ts), and every sitting
// starts Chrome with them. The app never changes them by itself: a later
// remote view from another device changes nothing.

import { DurableObject } from "cloudflare:workers";
import { matchMail, type Mail, type MailExpect, type MailKind, type MailMatch } from "../mail/match";
import {
  claimSitting,
  endSitting,
  eventCounts,
  LINKEDIN_STEP,
  LinkedInRefusal,
  markSolved,
  pageLoad,
  readEvent,
  readEvents,
  readLessons,
  readSitting,
  readSittings,
  readState,
  recordEvent,
  recordSignals,
  setSwitch,
  SITTING_START_SECONDS,
  sittingCounts,
  sittingHolder,
  unclaimSitting,
  type EventReport,
  type LearningCount,
  type Lesson,
  type LinkedInEvent,
  type LinkedInState,
  type PageAnswer,
  type PageKind,
  type SignalReport,
  type Sitting,
} from "./linkedin";
import { isOver, runObjectName, type Run, type RunRecord, type RunStart } from "./run";
import type { BrowserSettings } from "./steps";
import { appliedSteps, wakeStorage, type AppliedStep, type StorageStep } from "./storage";
import type { WaitName } from "./waits";

export interface ChiefEnv {
  RUN: DurableObjectNamespace<Run>;
  // The learning record's counts across accounts (linkedin_counts, migration 0024).
  DB: D1Database;
}

// A container route's answer: done, or refused with its status and why
// (linkedin.ts LinkedInRefusal, whose class does not cross a Durable Object call).
export type Refusable<T> = { ok: T } | { refused: { status: number; message: string } };

const refusable = <T>(work: () => T): Refusable<T> => {
  try {
    return { ok: work() };
  } catch (error) {
    if (error instanceof LinkedInRefusal) return { refused: { status: error.status, message: error.message } };
    throw error;
  }
};

// The user's LinkedIn record, as Admin · Runs shows it.
export interface LinkedInRecord {
  sittings: Sitting[];
  events: LinkedInEvent[];
  lessons: Lesson[];
}

export interface RunListing {
  runId: string;
  type: string;
  imageTag: string;
  startedAt: string;
}

// One open waiting record of one of the user's runs.
export interface WaitListing {
  runId: string;
  callId: string;
  name: WaitName;
  mail: { kind: MailKind; expects: MailExpect } | null;
  openedAt: string;
  timeoutAt: string;
}

// What a handed mail did: the run it woke, or why none woke.
export type MailHanded = { woke: { runId: string; callId: string } } | { woke: null; why: string };

// Append only, never edit (storage.ts).
export const CHIEF_STEPS: readonly StorageStep[] = [
  {
    name: "chief's user and runs",
    apply(sql) {
      sql.exec(`CREATE TABLE chief (
        only INTEGER PRIMARY KEY CHECK (only = 1),
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
      sql.exec(`CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        image_tag TEXT NOT NULL,
        started_at TEXT NOT NULL
      )`);
    },
  },
  {
    name: "the user's waiting list",
    apply(sql) {
      sql.exec(`CREATE TABLE waits (
        run_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mail TEXT,
        opened_at TEXT NOT NULL,
        timeout_at TEXT NOT NULL,
        PRIMARY KEY (run_id, call_id)
      )`);
    },
  },
  LINKEDIN_STEP,
  {
    name: "the user's browser locale and time zone",
    apply(sql) {
      sql.exec(`CREATE TABLE browser_settings (
        only INTEGER PRIMARY KEY CHECK (only = 1),
        locale TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        taken_at TEXT NOT NULL
      )`);
    },
  },
];

// The user's browser settings and when they were taken from their browser.
export interface KeptBrowserSettings extends BrowserSettings {
  takenAt: string;
}

export const runStub = (env: ChiefEnv, userId: string, runId: string): DurableObjectStub<Run> => env.RUN.getByName(runObjectName(userId, runId));

type WaitRow = { run_id: string; call_id: string; name: WaitName; mail: string | null; opened_at: string; timeout_at: string };

const toListing = (r: WaitRow): WaitListing => ({
  runId: r.run_id,
  callId: r.call_id,
  name: r.name,
  mail: r.mail ? (JSON.parse(r.mail) as WaitListing["mail"]) : null,
  openedAt: r.opened_at,
  timeoutAt: r.timeout_at,
});

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

export class Chief extends DurableObject<ChiefEnv> {
  constructor(ctx: DurableObjectState, env: ChiefEnv) {
    super(ctx, env);
    void wakeStorage(ctx, "Chief", CHIEF_STEPS);
  }

  // This object's user, the one it is named for and recorded at its first
  // run; any other user is refused, since one Chief serves one user.
  // Undefined before the first run.
  private servedUser(userId: string): string | undefined {
    const named = this.ctx.id.name;
    if (named !== undefined && named !== userId) throw new Error(`this Chief serves user ${named}`);
    const served = this.ctx.storage.sql.exec<{ user_id: string }>("SELECT user_id FROM chief").toArray()[0]?.user_id;
    if (served !== undefined && served !== userId) throw new Error(`this Chief serves user ${served}`);
    return served;
  }

  private claim(userId: string, at: Date): void {
    if (this.servedUser(userId) === undefined) this.ctx.storage.sql.exec("INSERT INTO chief (only, user_id, created_at) VALUES (1, ?, ?)", userId, at.toISOString());
  }

  // Starts a run of `type` for the user on `imageTag`: names it, lists it,
  // and records it in its `Run` object, which takes its first step from its
  // own alarm when `text` is given (run.ts).
  async startRun(input: Omit<RunStart, "runId">, at: Date = new Date()): Promise<RunRecord> {
    this.claim(input.userId, at);
    return this.recordRun(crypto.randomUUID(), input, at, () => {});
  }

  // Lists the run and records it in its Run object; a run its object refuses
  // is taken off the list again, and `undo` reverses whatever else was
  // written for it.
  private async recordRun(runId: string, input: Omit<RunStart, "runId">, at: Date, undo: () => void): Promise<RunRecord> {
    this.ctx.storage.sql.exec("INSERT INTO runs (run_id, type, image_tag, started_at) VALUES (?, ?, ?, ?)", runId, input.type, input.imageTag, at.toISOString());
    try {
      return await runStub(this.env, input.userId, runId).begin({ ...input, runId }, at);
    } catch (error) {
      this.ctx.storage.sql.exec("DELETE FROM runs WHERE run_id = ?", runId);
      undo();
      throw error;
    }
  }

  // ----- LinkedIn account safety (T26, linkedin.ts) -----

  // Starts a LinkedIn sitting: a browser run that holds the user's one
  // sitting slot until it ends. Refused, saying why, while another sitting
  // runs, the switch is off, a stop is open, or LinkedIn work is paused. The
  // slot is checked and taken in one synchronous write, so two starts can
  // never both take it.
  async startSitting(input: Omit<RunStart, "runId" | "browser">, at: Date = new Date()): Promise<RunRecord> {
    this.claim(input.userId, at);
    await this.freeEndedSitting(input.userId, at);
    const runId = crypto.randomUUID();
    try {
      claimSitting(this.ctx.storage.sql, runId, at);
    } catch (error) {
      if (error instanceof LinkedInRefusal) throw new Error(error.message);
      throw error;
    }
    return this.recordRun(runId, { ...input, browser: true }, at, () => unclaimSitting(this.ctx.storage.sql, runId));
  }

  // A slot still held by a run that has ended (its Run object's end did not
  // reach this Chief) is freed, its sitting closed at the run's own end. A
  // holder with no run record yet may still be starting (its `Run.begin` is in
  // flight); it keeps the slot for `SITTING_START_SECONDS`, then is lost.
  private async freeEndedSitting(userId: string, at: Date): Promise<void> {
    const holder = sittingHolder(this.ctx.storage.sql);
    if (holder === null) return;
    const record = await runStub(this.env, userId, holder).record();
    if (record && !isOver(record.state)) return;
    if (!record) {
      const started = readSitting(this.ctx.storage.sql, holder)?.startedAt;
      if (started && at.getTime() - Date.parse(started) < SITTING_START_SECONDS * 1000) return;
    }
    await this.closeSitting(holder, record ? record.state : "lost", record ? new Date(record.updatedAt) : at);
  }

  private async closeSitting(runId: string, how: string, at: Date): Promise<void> {
    const closed = endSitting(this.ctx.storage.sql, runId, how, at);
    if (closed) await this.addCounts(sittingCounts(closed), at);
  }

  // A run has ended (Run.finish or Run.fail): its sitting, if it was one,
  // ends with it and frees the slot. Any other run changes nothing.
  async endSitting(userId: string, runId: string, how: string, at: Date = new Date()): Promise<void> {
    this.servedUser(userId);
    await this.closeSitting(runId, how, at);
  }

  // The cross-account counts: kinds and counts, never a user. A failed write
  // is logged; the user's own record here is the authority.
  private async addCounts(counts: LearningCount[], at: Date): Promise<void> {
    const day = at.toISOString().slice(0, 10);
    const rows = counts.filter((c) => c.count > 0);
    if (!rows.length) return;
    try {
      await this.env.DB.batch(
        rows.map((c) =>
          this.env.DB.prepare("INSERT INTO linkedin_counts (day, what, count) VALUES (?, ?, ?) ON CONFLICT (day, what) DO UPDATE SET count = count + excluded.count").bind(day, c.what, c.count),
        ),
      );
    } catch (error) {
      console.error(`chief: LinkedIn counts not added to linkedin_counts: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The page gate, before every LinkedIn page load (linkedin.ts pageLoad).
  linkedinPage(userId: string, runId: string, kind: PageKind, at: Date = new Date()): PageAnswer {
    this.servedUser(userId);
    return pageLoad(this.ctx.storage.sql, runId, kind, at);
  }

  linkedinSignals(userId: string, runId: string, report: SignalReport): Refusable<Sitting> {
    this.servedUser(userId);
    return refusable(() => recordSignals(this.ctx.storage.sql, runId, report));
  }

  // What LinkedIn showed, with its sealed screenshot's key or why there is
  // none; the stop rule acts in the same write (linkedin.ts recordEvent).
  async linkedinEvent(userId: string, runId: string, report: EventReport, screenshot: { key: string } | { note: string }, at: Date = new Date()): Promise<Refusable<{ event: LinkedInEvent; stopped: boolean }>> {
    this.servedUser(userId);
    const recorded = refusable(() => recordEvent(this.ctx.storage.sql, runId, report, screenshot, at));
    if ("ok" in recorded) await this.addCounts(eventCounts(recorded.ok.event), at);
    return recorded;
  }

  linkedin(userId: string, at: Date = new Date()): LinkedInState {
    this.servedUser(userId);
    return readState(this.ctx.storage.sql, at);
  }

  linkedinRecord(userId: string): LinkedInRecord {
    this.servedUser(userId);
    const sql = this.ctx.storage.sql;
    return { sittings: readSittings(sql), events: readEvents(sql), lessons: readLessons(sql) };
  }

  linkedinEventById(userId: string, id: number): LinkedInEvent | undefined {
    this.servedUser(userId);
    return readEvent(this.ctx.storage.sql, id);
  }

  // The user's own switch: off stops the sitting in flight before its next
  // page load and starts none; on ends every stop that turned it off.
  setLinkedInSwitch(userId: string, on: boolean, at: Date = new Date()): LinkedInState {
    this.claim(userId, at);
    setSwitch(this.ctx.storage.sql, on, at);
    return readState(this.ctx.storage.sql, at);
  }

  // The user solved a security check, captcha or code request in the remote
  // view: its stop ends, and LinkedIn work pauses for a day (L19).
  markLinkedInSolved(userId: string, eventId: number, at: Date = new Date()): Refusable<LinkedInState> {
    this.servedUser(userId);
    return refusable(() => {
      markSolved(this.ctx.storage.sql, eventId, at);
      return readState(this.ctx.storage.sql, at);
    });
  }

  // The user's runs, newest first.
  runs(userId: string): RunListing[] {
    if (this.servedUser(userId) === undefined) return [];
    return this.ctx.storage.sql
      .exec<{ run_id: string; type: string; image_tag: string; started_at: string }>("SELECT run_id, type, image_tag, started_at FROM runs ORDER BY started_at DESC, run_id")
      .toArray()
      .map((r) => ({ runId: r.run_id, type: r.type, imageTag: r.image_tag, startedAt: r.started_at }));
  }

  // Lists an open waiting record of one of the user's runs, sent by that
  // run's own object; listing the same record again keeps one entry.
  listWait(entry: WaitListing & { userId: string }, at: Date = new Date()): void {
    this.claim(entry.userId, at);
    this.ctx.storage.sql.exec(
      "INSERT INTO waits (run_id, call_id, name, mail, opened_at, timeout_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, call_id) DO UPDATE SET timeout_at = excluded.timeout_at",
      entry.runId,
      entry.callId,
      entry.name,
      entry.mail ? JSON.stringify(entry.mail) : null,
      entry.openedAt,
      entry.timeoutAt,
    );
  }

  unlistWait(userId: string, runId: string, callId: string): void {
    this.servedUser(userId);
    this.ctx.storage.sql.exec("DELETE FROM waits WHERE run_id = ? AND call_id = ?", runId, callId);
  }

  // Everything the user's runs wait on, oldest first.
  waitingList(userId: string): WaitListing[] {
    if (this.servedUser(userId) === undefined) return [];
    return this.ctx.storage.sql.exec<WaitRow>("SELECT * FROM waits ORDER BY opened_at, run_id, call_id").toArray().map(toListing);
  }

  // A mail for this user, from whichever source received it: given to the
  // oldest waiting run whose expectation it meets, which wakes with it. Mail
  // that wakes no run is dropped here, unstored; the caller logs one line
  // naming the sender's domain, never its subject or body (design-v3 9.4).
  async handMail(userId: string, mail: Mail, at: Date = new Date()): Promise<MailHanded> {
    if (this.servedUser(userId) === undefined) return { woke: null, why: "this user has no runs" };
    const waiting = this.ctx.storage.sql.exec<WaitRow>("SELECT * FROM waits WHERE name = 'await_email' ORDER BY opened_at, run_id, call_id").toArray().map(toListing);
    if (!waiting.length) return { woke: null, why: "no run waits for mail" };
    let closest: MailMatch | undefined;
    for (const wait of waiting) {
      if (!wait.mail) continue;
      const match = matchMail(mail, { kind: wait.mail.kind, expects: wait.mail.expects, openedAt: wait.openedAt, timeoutAt: wait.timeoutAt });
      if (!match.matched) {
        if (!closest || rank(match) > rank(closest)) closest = match;
        continue;
      }
      let answered;
      try {
        answered = await runStub(this.env, userId, wait.runId).answer(wait.callId, match.result, "mail", at);
      } catch (error) {
        console.error(`chief: mail for run ${wait.runId} not taken: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (answered.changed) return { woke: { runId: wait.runId, callId: wait.callId } };
      // Closed already, or ended with its run: the entry was stale.
      this.unlistWait(userId, wait.runId, wait.callId);
    }
    return { woke: null, why: closest && !closest.matched ? `${closest.why} (from ${domainOf(mail.from)})` : "no waiting run took it" };
  }

  // The user's browser locale and time zone, or null before their first
  // remote view.
  browserSettings(userId: string): KeptBrowserSettings | null {
    if (this.servedUser(userId) === undefined) return null;
    const row = this.ctx.storage.sql.exec<{ locale: string; time_zone: string; taken_at: string }>("SELECT locale, time_zone, taken_at FROM browser_settings").toArray()[0];
    return row ? { locale: row.locale, timeZone: row.time_zone, takenAt: row.taken_at } : null;
  }

  // Keeps the settings the user's browser reported, the first time only;
  // returns what is kept, which later reports never change.
  keepBrowserSettings(userId: string, settings: BrowserSettings, at: Date = new Date()): KeptBrowserSettings {
    this.claim(userId, at);
    this.ctx.storage.sql.exec("INSERT INTO browser_settings (only, locale, time_zone, taken_at) VALUES (1, ?, ?, ?) ON CONFLICT (only) DO NOTHING", settings.locale, settings.timeZone, at.toISOString());
    return this.browserSettings(userId)!;
  }

  storageSteps(): AppliedStep[] {
    return appliedSteps(this.ctx.storage.sql);
  }
}

// How near a mail came to a wait, for the one log line: the furthest check
// it passed.
const ORDER: Array<Extract<MailMatch, { matched: false }>["why"]> = ["sender not verified", "sender not expected", "outside the window", "subject not expected", "no code", "no link"];
const rank = (m: MailMatch): number => (m.matched ? ORDER.length : ORDER.indexOf(m.why));
