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

import { DurableObject } from "cloudflare:workers";
import { matchMail, type Mail, type MailExpect, type MailKind, type MailMatch } from "../mail/match";
import { runObjectName, type Run, type RunRecord, type RunStart } from "./run";
import { appliedSteps, wakeStorage, type AppliedStep, type StorageStep } from "./storage";
import type { WaitName } from "./waits";

export interface ChiefEnv {
  RUN: DurableObjectNamespace<Run>;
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
];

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
    const runId = crypto.randomUUID();
    this.ctx.storage.sql.exec("INSERT INTO runs (run_id, type, image_tag, started_at) VALUES (?, ?, ?, ?)", runId, input.type, input.imageTag, at.toISOString());
    try {
      return await runStub(this.env, input.userId, runId).begin({ ...input, runId }, at);
    } catch (error) {
      this.ctx.storage.sql.exec("DELETE FROM runs WHERE run_id = ?", runId);
      throw error;
    }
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

  storageSteps(): AppliedStep[] {
    return appliedSteps(this.ctx.storage.sql);
  }
}

// How near a mail came to a wait, for the one log line: the furthest check
// it passed.
const ORDER: Array<Extract<MailMatch, { matched: false }>["why"]> = ["sender not verified", "sender not expected", "outside the window", "subject not expected", "no code", "no link"];
const rank = (m: MailMatch): number => (m.matched ? ORDER.length : ORDER.indexOf(m.why));
