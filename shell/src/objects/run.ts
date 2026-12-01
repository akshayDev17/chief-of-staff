// The `Run` object (design-v3 2.4): one per run, named by its user and run
// (runObjectName). It owns the run's record: whose run it is, its type, its
// state, the agent image tag it started on and the prompt version label that
// image carries (design-v3 2.4, 2.5), the run's memory, its ADK session
// (sessions.ts), and what it waits on (waits.ts), all in its own SQLite
// storage, which it upgrades itself when it wakes (storage.ts).
//
// The image tag is fixed at `begin` and never changes, so a parked run
// resumes on the tag it started on, whatever tag new runs start on by then
// (T22). The prompt version label is recorded at `begin` when the caller
// knows it, or once afterwards when the container reports it; a different
// label for the same run is refused. A new run's tag is the current one
// (src/agent/start-run.ts).
//
// States: running -> parked -> running -> ... -> finished, or -> failed when
// the run ends because a step failed, or, running or parked, when the
// sandbox's Worker cannot continue it (`abandon`, saying why; ADR-019.5)
// (isOver: either ends it). Each change is a
// row in `run_moves` with its time, and each step in a container a row in
// `run_steps`, with the tag it ran on, its container's instance type and
// start time, and how it ended.
//
// A browser run (T27) keeps its page across a cold resume: before its
// container stops on a waiting call, the run has the container save its
// browser state through files.cos, and every resume step has the new
// container restore it first, before the step is sent (src/agent/
// container.ts). Reopening the form and refilling it from the saved answers
// are the agent's, with Chrome (T27, M12, M13).
//
// Every step runs from the object's alarm, so nothing waits on a caller:
//   - the start: `begin` with the run's first message queues it;
//   - a timeout: an open waiting record past its time closes with the
//     timeout's result (waits.ts WAIT_POLICIES: the defined next step);
//   - a delivery: a closed record's result goes to the agent as the function
//     response of the call it closes, in a new container on the run's own tag.
// A reply (`answer`) or a matching mail (the user's Chief, handMail) closes a
// record; a second one finds it closed and changes nothing. A record still
// open when the run finishes is closed then, ended. A step's time is
// bounded by the alarm's: Cloudflare gives an alarm handler 15 minutes of
// wall time, and the longest step, a start that holds its container open for
// an answer (L17, 10 minutes), fits inside it.
//
// A step that fails: a start ends the run (failed), since
// what it did is unknown; a delivery leaves the run parked and tries again
// (waits.ts DELIVERY_RETRY_SECONDS), then waits for the reply control's
// Deliver again. A delivery that failed because every model its task has
// saved is blocked by the user's settings (models.cos models_blocked;
// models/tasks.ts readBlockedNotice) is not tried again by itself: it waits
// for Deliver again once the user chooses another model. The container is stopped when every step ends, whatever
// happened. A step whose instance ended during it (the alarm's wall time ran
// out, or the instance was evicted) is found still open by the next alarm
// and counted as failed the same way: a lost delivery is a failed delivery,
// whatever state its run was left in.

import { DurableObject } from "cloudflare:workers";
import { agentImage, checkAgentImage, NO_BROWSER_SIZE, restoreBrowserState, saveBrowserState, sendStep, startAgent, stopAgent, type AgentStarted, type ImageCheck } from "../agent/container";
import { MODELS_BLOCKED, readFileStore } from "../agent/cos";
import { cosFetchers } from "../agent/names";
import type { RunReply, RunStep, WaitingCall } from "../agent/seam";
import { browserStateKey, deleteUserFile, putUserFile, userFileKey } from "../files";
import type { Refusable } from "./chief";
import { handleLinkedInRequest, imageType, isLinkedInPath, LinkedInRefusal } from "./linkedin";
import { readMailExpect, type MailExpect } from "../mail/match";
import { readBlockedNotice } from "../models/tasks";
import { recordContainerStart, recordContainerStop, type OpenContainerRun, type StrandedEnd } from "../meter/container-runs";
import type { Chief } from "./chief";
import { handleSessionRequest } from "./sessions";
import { appliedSteps, upgradeStorage, wakeStorage, type AppliedStep, type StorageStep, type StorageUpgrade } from "./storage";
import {
  claimEffect,
  closeWait,
  createWaitTables,
  deliverAgain,
  dueDelivery,
  dueTimeouts,
  handleWaitRequest,
  isWaitPath,
  LONGEST_WAIT_SECONDS,
  markDelivered,
  markDeliveryFailed,
  nextWaitTime,
  openWait,
  readEffects,
  readWait,
  readWaits,
  recordEffect,
  Refusal,
  stopDeliveries,
  timedOutResult,
  type ClosedBy,
  type EffectRecord,
  type JsonObject,
  type OpenWait,
  type PollReply,
  type RunWaitFacts,
  type WaitRecord,
} from "./waits";

export type RunState = "running" | "parked" | "finished" | "failed";

// The run has ended, either way: nothing more runs, waits or is delivered.
export const isOver = (state: RunState): boolean => state === "finished" || state === "failed";

export interface RunStart {
  userId: string;
  runId: string;
  // The run type (design-v3 2.5), e.g. role_search.
  type: string;
  imageTag: string;
  promptVersion?: string;
  // The run's first message to its agent: given, the start is queued at once.
  text?: string;
  // The mail the run may wake on (await_email), set by the shell, never by
  // the model.
  mail?: MailExpect;
  // A timeout for the run's waits shorter than their own (the reply
  // control's short-timeout proof, M3 step 6).
  waitTimeoutSeconds?: number;
  // The run drives a browser: its state is saved before its container stops
  // to wait, and restored on every cold resume.
  browser?: boolean;
}

export interface RunRecord {
  runId: string;
  userId: string;
  type: string;
  state: RunState;
  imageTag: string;
  promptVersion: string | null;
  mail: MailExpect | null;
  waitTimeoutSeconds: number | null;
  browser: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RunMove {
  at: string;
  from: RunState | null;
  to: RunState;
}

export type StepOutcome = "finished" | "waiting" | "failed";

// One step in a container: a start, or a delivery of the result of `callId`.
export interface RunStepRecord {
  kind: "start" | "resume";
  callId: string | null;
  imageTag: string;
  prompts: string | null;
  startedAt: string;
  endedAt: string | null;
  outcome: StepOutcome | null;
  // The agent's last words when it finished, the call it waits on, or why it failed.
  detail: string | null;
  // The instance type the step's container was started as, e.g. basic.
  // Null for a step recorded before the run kept it.
  size: string | null;
  // Milliseconds from the container's start to the image answering, as the
  // Worker timed it (AgentStarted.readyMs). Null while it starts, for a
  // container that never answered, and for a step recorded before the run
  // kept it.
  readyMs: number | null;
  // Why the image was refused after it answered (readyMs is then set): the
  // wrong tag, or an info the Worker could not read. Null otherwise.
  refusal: string | null;
}

// User ids are the users table's UUIDs (and the storage check's own ids,
// storage-check.ts); run ids are UUIDs. Neither holds a "/", so a name is
// read back one way only.
const ID = /^[A-Za-z0-9-]{1,80}$/;

export const runObjectName = (userId: string, runId: string): string => {
  if (!ID.test(userId) || !ID.test(runId)) throw new Error("a run's user id and run id are letters, digits and dashes");
  return `${userId}/${runId}`;
};

// Append only, never edit (storage.ts). Step 1's tables follow ADK 2.15's
// SqliteSessionService for the session and its events.
export const RUN_STEPS: readonly StorageStep[] = [
  {
    name: "run record and ADK session",
    apply(sql) {
      sql.exec(`CREATE TABLE run (
        only INTEGER PRIMARY KEY CHECK (only = 1),
        run_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'parked', 'finished')),
        image_tag TEXT NOT NULL,
        prompt_version TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      sql.exec(`CREATE TABLE sessions (
        app_name TEXT NOT NULL,
        user_id TEXT NOT NULL,
        id TEXT NOT NULL,
        state TEXT NOT NULL,
        create_time REAL NOT NULL,
        update_time REAL NOT NULL,
        PRIMARY KEY (app_name, user_id, id)
      )`);
      sql.exec(`CREATE TABLE events (
        seq INTEGER PRIMARY KEY,
        app_name TEXT NOT NULL,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        timestamp REAL NOT NULL,
        event TEXT NOT NULL,
        UNIQUE (app_name, user_id, session_id, id)
      )`);
    },
  },
  {
    name: "run moves",
    apply(sql) {
      sql.exec(`CREATE TABLE run_moves (
        seq INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL
      )`);
    },
  },
  {
    name: "waits, effects and steps",
    apply(sql) {
      createWaitTables(sql);
      sql.exec(`CREATE TABLE run_steps (
        seq INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('start', 'resume')),
        call_id TEXT,
        image_tag TEXT NOT NULL,
        prompts TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        outcome TEXT CHECK (outcome IN ('finished', 'waiting', 'failed')),
        detail TEXT
      )`);
      // The run's first message, its mail, its waits' timeout, and whether
      // it drives a browser.
      sql.exec("ALTER TABLE run ADD COLUMN start_text TEXT");
      sql.exec("ALTER TABLE run ADD COLUMN mail TEXT");
      sql.exec("ALTER TABLE run ADD COLUMN wait_timeout_seconds INTEGER");
      sql.exec("ALTER TABLE run ADD COLUMN browser INTEGER NOT NULL DEFAULT 0 CHECK (browser IN (0, 1))");
    },
  },
  {
    name: "step container size and start time",
    apply(sql) {
      // Each step's instance type, how long its container took to answer,
      // and why an image that answered was refused (the wrong tag, an info it
      // could not read), so its start time is not read as a failure to answer.
      sql.exec("ALTER TABLE run_steps ADD COLUMN size TEXT");
      sql.exec("ALTER TABLE run_steps ADD COLUMN ready_ms INTEGER CHECK (ready_ms IS NULL OR ready_ms >= 0)");
      sql.exec("ALTER TABLE run_steps ADD COLUMN refusal TEXT");
    },
  },
  {
    name: "failed run state",
    apply(sql) {
      // A run that ends because a step failed is `failed`, beside
      // `finished`. SQLite cannot widen a CHECK in place, so the run table
      // is rebuilt with every column and row as it was; runs that ended
      // before keep their stored `finished`.
      sql.exec(`CREATE TABLE run_widened (
        only INTEGER PRIMARY KEY CHECK (only = 1),
        run_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'parked', 'finished', 'failed')),
        image_tag TEXT NOT NULL,
        prompt_version TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        start_text TEXT,
        mail TEXT,
        wait_timeout_seconds INTEGER,
        browser INTEGER NOT NULL DEFAULT 0 CHECK (browser IN (0, 1))
      )`);
      const columns = "only, run_id, user_id, type, state, image_tag, prompt_version, created_at, updated_at, start_text, mail, wait_timeout_seconds, browser";
      sql.exec(`INSERT INTO run_widened (${columns}) SELECT ${columns} FROM run`);
      sql.exec("DROP TABLE run");
      sql.exec("ALTER TABLE run_widened RENAME TO run");
    },
  },
];

const MOVES: Record<RunState, readonly RunState[]> = { running: ["parked", "finished", "failed"], parked: ["running"], finished: [], failed: [] };
// A run this Worker cannot continue (`abandon`) ends failed from parked too.
const ABANDON_MOVES: Record<RunState, readonly RunState[]> = { running: ["failed"], parked: ["failed"], finished: [], failed: [] };

// Why an abandoned run ended, in the object's key-value storage, beside its
// SQL tables rather than in a storage step: a sandbox Run object can hold the
// storage steps of another branch's Worker (ADR-019.5), and a key needs no
// step to be read by any of them.
const ENDED_WHY = "ended_why";

type RunRow = {
  run_id: string;
  user_id: string;
  type: string;
  state: RunState;
  image_tag: string;
  prompt_version: string | null;
  created_at: string;
  updated_at: string;
  start_text: string | null;
  mail: string | null;
  wait_timeout_seconds: number | null;
  browser: number;
};

const toRecord = (r: RunRow): RunRecord => ({
  runId: r.run_id,
  userId: r.user_id,
  type: r.type,
  state: r.state,
  imageTag: r.image_tag,
  promptVersion: r.prompt_version,
  mail: r.mail ? (JSON.parse(r.mail) as MailExpect) : null,
  waitTimeoutSeconds: r.wait_timeout_seconds,
  browser: r.browser === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

// The storage check's own users (storage-check.ts). A users-table id is a
// bare UUID, so it never starts with this.
export const STORAGE_CHECK_USER_PREFIX = "storage-check-";
export const isStorageCheckUser = (userId: string): boolean => userId.startsWith(STORAGE_CHECK_USER_PREFIX) && ID.test(userId);

// What the storage check seeds: a parked run whose storage holds every
// step but the last, written with step 1's tables only (storage-check.ts).
export interface StorageCheckSeed {
  userId: string;
  runId: string;
  at: string;
}

export interface RunEnv {
  // agent_runs: the tag each unfinished run uses (migration 0021), and the
  // owner-cost meter's rows for the run's containers (container_runs,
  // src/meter/container-runs.ts).
  DB: D1Database;
  // The run's user's Chief, which lists what the user's runs wait on.
  CHIEF: DurableObjectNamespace<Chief>;
  // The users' files, where a browser run's state is kept (files.cos), and a
  // LinkedIn sitting's screenshots: not bound until the account has a bucket.
  FILES?: R2Bucket;
  // The vault key, which seals each file with its user's own key (src/vault.ts).
  VAULT_KEY?: string;
}

// A Chief's answer to a container route, as the route's refusal when refused.
const unwrap = <T>(answer: Refusable<T>): T => {
  if ("refused" in answer) throw new LinkedInRefusal(answer.refused.status, answer.refused.message);
  return answer.ok;
};

// A wait's shortest timeout: long enough for a reply control's test.
export const MIN_WAIT_TIMEOUT_SECONDS = 60;

// What `answer` did: closed the record with this result, or found it
// already closed and changed nothing.
export interface Answered {
  changed: boolean;
  wait: WaitRecord;
}

const describeError = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 500);

// A failed step's words. A step that failed because every model its task has
// saved is blocked by the user's settings says only models.cos's own code and
// the notice: the failure's kind and any wrapper the image's model client put
// around models.cos's words are dropped, so a run on any image tag reads the same.
export function stepFailure(words: string): string {
  const notice = readBlockedNotice(words);
  return notice ? `${MODELS_BLOCKED}: ${notice.text}.` : words;
}

export class Run extends DurableObject<RunEnv> {
  private readonly woke: Promise<StorageUpgrade>;
  // A step is in its container: a second one is never run beside it.
  private stepping = false;
  // The container's long polls of a held record, each woken when it closes.
  private readonly pollers = new Map<string, Set<() => void>>();

  constructor(ctx: DurableObjectState, env: RunEnv) {
    super(ctx, env);
    this.woke = wakeStorage(ctx, "Run", RUN_STEPS);
  }

  // What this instance's wake applied: the steps its storage held when it
  // woke, and after.
  wakeUpgrade(): Promise<StorageUpgrade> {
    return this.woke;
  }

  private row(): RunRow | undefined {
    return this.ctx.storage.sql.exec<RunRow>("SELECT * FROM run").toArray()[0];
  }

  private held(): RunRow {
    const row = this.row();
    if (!row) throw new Error("this Run object holds no run yet");
    return row;
  }

  record(): RunRecord | null {
    const row = this.row();
    return row ? toRecord(row) : null;
  }

  moves(): RunMove[] {
    return this.ctx.storage.sql
      .exec<{ at: string; from_state: RunState | null; to_state: RunState }>("SELECT at, from_state, to_state FROM run_moves ORDER BY seq")
      .toArray()
      .map((m) => ({ at: m.at, from: m.from_state, to: m.to_state }));
  }

  steps(): RunStepRecord[] {
    return this.ctx.storage.sql
      .exec<{
        kind: "start" | "resume";
        call_id: string | null;
        image_tag: string;
        prompts: string | null;
        started_at: string;
        ended_at: string | null;
        outcome: StepOutcome | null;
        detail: string | null;
        size: string | null;
        ready_ms: number | null;
        refusal: string | null;
      }>("SELECT * FROM run_steps ORDER BY seq")
      .toArray()
      .map((s) => ({
        kind: s.kind,
        callId: s.call_id,
        imageTag: s.image_tag,
        prompts: s.prompts,
        startedAt: s.started_at,
        endedAt: s.ended_at,
        outcome: s.outcome,
        detail: s.detail,
        size: s.size,
        readyMs: s.ready_ms,
        refusal: s.refusal,
      }));
  }

  waits(): WaitRecord[] {
    return readWaits(this.ctx.storage.sql);
  }

  effects(): EffectRecord[] {
    return readEffects(this.ctx.storage.sql);
  }

  storageSteps(): AppliedStep[] {
    return appliedSteps(this.ctx.storage.sql);
  }

  // Records the run, running, and the tag it uses in D1; with a first
  // message, queues its start. The same start again returns the record as it
  // is; any other run is refused, since one object holds one run.
  async begin(start: RunStart, at: Date = new Date()): Promise<RunRecord> {
    const name = runObjectName(start.userId, start.runId);
    const named = this.ctx.id.name;
    if (named !== undefined && named !== name) throw new Error(`this Run object is named for ${named}`);
    if (!start.type || !start.imageTag) throw new Error("a run starts with a type and an image tag");
    if (start.promptVersion === "") throw new Error("a prompt version label is not empty");
    if (start.text !== undefined && !start.text.trim()) throw new Error("a run's first message is not empty");
    const mail = start.mail === undefined ? null : readMailExpect(start.mail);
    const timeout = start.waitTimeoutSeconds;
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < MIN_WAIT_TIMEOUT_SECONDS || timeout > LONGEST_WAIT_SECONDS)) {
      throw new Error(`a run's wait timeout is a whole number of seconds from ${MIN_WAIT_TIMEOUT_SECONDS} to ${LONGEST_WAIT_SECONDS}`);
    }
    const browser = start.browser === true ? 1 : 0;
    const existing = this.row();
    if (existing) {
      if (
        existing.user_id !== start.userId ||
        existing.run_id !== start.runId ||
        existing.type !== start.type ||
        existing.image_tag !== start.imageTag ||
        existing.start_text !== (start.text ?? null) ||
        existing.mail !== (mail ? JSON.stringify(mail) : null) ||
        existing.wait_timeout_seconds !== (timeout ?? null) ||
        existing.browser !== browser
      ) {
        throw new Error(`this Run object holds run ${existing.run_id} of user ${existing.user_id}, type ${existing.type}, image ${existing.image_tag}`);
      }
      if (start.promptVersion !== undefined) return this.recordPromptVersion(start.promptVersion, at);
      return toRecord(existing);
    }
    const when = at.toISOString();
    // D1 first: a tag is never retired while a run that uses it is unfinished.
    await this.env.DB.prepare("INSERT INTO agent_runs (run_id, user_id, type, image_tag, started_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id) DO NOTHING")
      .bind(start.runId, start.userId, start.type, start.imageTag, when)
      .run();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO run (only, run_id, user_id, type, state, image_tag, prompt_version, created_at, updated_at, start_text, mail, wait_timeout_seconds, browser) VALUES (1, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)",
        start.runId,
        start.userId,
        start.type,
        start.imageTag,
        start.promptVersion ?? null,
        when,
        when,
        start.text ?? null,
        mail ? JSON.stringify(mail) : null,
        timeout ?? null,
        browser,
      );
      this.ctx.storage.sql.exec("INSERT INTO run_moves (at, from_state, to_state) VALUES (?, NULL, 'running')", when);
    });
    await this.scheduleNext();
    return toRecord(this.held());
  }

  recordPromptVersion(label: string, at: Date = new Date()): RunRecord {
    if (!label) throw new Error("a prompt version label is not empty");
    const row = this.held();
    if (row.prompt_version === label) return toRecord(row);
    if (row.prompt_version !== null) throw new Error(`run ${row.run_id} already records prompt version ${row.prompt_version}`);
    this.ctx.storage.sql.exec("UPDATE run SET prompt_version = ?, updated_at = ?", label, at.toISOString());
    return toRecord(this.held());
  }

  // A move with `why` is an abandon: it may end a parked run, and keeps why
  // in the same write.
  private move(to: RunState, at: Date, why: string | null = null): RunRecord {
    const row = this.held();
    if (!(why === null ? MOVES : ABANDON_MOVES)[row.state].includes(to)) throw new Error(`run ${row.run_id} is ${row.state} and cannot become ${to}`);
    const when = at.toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE run SET state = ?, updated_at = ?", to, when);
      this.ctx.storage.sql.exec("INSERT INTO run_moves (at, from_state, to_state) VALUES (?, ?, ?)", when, row.state, to);
      if (why !== null) this.ctx.storage.kv.put(ENDED_WHY, why);
    });
    return toRecord(this.held());
  }

  // Why the run was abandoned, or null for a run that was not.
  endedWhy(): string | null {
    return this.ctx.storage.kv.get<string>(ENDED_WHY) ?? null;
  }

  park(at: Date = new Date()): RunRecord {
    return this.move("parked", at);
  }

  resume(at: Date = new Date()): RunRecord {
    return this.move("running", at);
  }

  // Ends the run: `finish` when it ended as it should, `fail` when a step
  // failed. In the same turn it ends its open
  // waits, so nothing can answer them after, and drops the deliveries still
  // due, which no step will take; then marks its tag free in D1, deletes its
  // saved browser state from the user's files (when a bucket is bound), and
  // takes the ended waits off the user's list. A D1 failure leaves the tag
  // kept, the safe side; a failed delete is logged, and the run still ends.
  finish(at: Date = new Date()): Promise<RunRecord> {
    return this.end("finished", at);
  }

  fail(at: Date = new Date()): Promise<RunRecord> {
    return this.end("failed", at);
  }

  // Ends a run this Worker cannot continue, running or parked, by the same
  // path as `fail`, keeping `why` for its page (the sandbox only:
  // src/agent/unspoken-runs.ts). Its D1 row is marked finished whatever
  // state the run is in, so a run that ended while that write failed frees
  // its tag now. An object holding no run marks the named run's row finished
  // and returns null. Mid-step it is refused, and the sweep asks again.
  async abandon(run: { userId: string; runId: string }, why: string, at: Date = new Date()): Promise<RunRecord | null> {
    const named = this.ctx.id.name;
    if (named !== undefined && named !== runObjectName(run.userId, run.runId)) throw new Error(`this Run object is named for ${named}`);
    if (!why) throw new Error("an abandoned run says why");
    const row = this.row();
    if (row && !isOver(row.state)) {
      if (this.stepping) throw new Error(`run ${row.run_id} is in a step`);
      return this.end("failed", at, why);
    }
    await this.env.DB.prepare("UPDATE agent_runs SET finished_at = ? WHERE run_id = ? AND user_id = ? AND finished_at IS NULL").bind(at.toISOString(), run.runId, run.userId).run();
    return row ? toRecord(row) : null;
  }

  private async end(to: "finished" | "failed", at: Date, why: string | null = null): Promise<RunRecord> {
    const record = this.move(to, at, why);
    const ended = this.waits()
      .filter((w) => w.state === "open")
      .filter((w) => closeWait(this.ctx.storage.sql, w.callId, { status: "run_finished" }, "finish", at))
      .map((w) => w.callId);
    stopDeliveries(this.ctx.storage.sql);
    try {
      await this.env.DB.prepare("UPDATE agent_runs SET finished_at = ? WHERE run_id = ? AND finished_at IS NULL").bind(at.toISOString(), record.runId).run();
    } catch (error) {
      console.error(`run ${record.runId}: finished, but its tag was not marked free: ${describeError(error)}`);
    }
    if (this.env.FILES) {
      await deleteUserFile(this.env.FILES, record.userId, browserStateKey(record.userId, record.runId)).catch((error) =>
        console.error(`run ${record.runId}: finished, but its browser state was not deleted: ${describeError(error)}`),
      );
    }
    for (const callId of ended) await this.unlist(callId);
    try {
      await this.chief().endSitting(record.userId, record.runId, to, at);
    } catch (error) {
      // The Chief frees a slot whose run has ended when the next sitting asks.
      console.error(`run ${record.runId}: ${to}, but the user's Chief was not told its sitting ended: ${describeError(error)}`);
    }
    await this.ctx.storage.deleteAlarm();
    return record;
  }

  private facts(): RunWaitFacts {
    const row = this.held();
    return { mail: row.mail ? (JSON.parse(row.mail) as MailExpect) : null, timeoutSeconds: row.wait_timeout_seconds };
  }

  private chief() {
    return this.env.CHIEF.getByName(this.held().user_id);
  }

  // Lists an open record on the user's Chief, so a reply or a mail can find
  // it (chief.ts). Opening the same call again lists it again.
  private async list(wait: WaitRecord): Promise<void> {
    const row = this.held();
    await this.chief().listWait({
      userId: row.user_id,
      runId: row.run_id,
      callId: wait.callId,
      name: wait.name,
      mail: wait.mail,
      openedAt: wait.openedAt,
      timeoutAt: wait.timeoutAt,
    });
  }

  private async unlist(callId: string): Promise<void> {
    const row = this.held();
    try {
      await this.chief().unlistWait(row.user_id, row.run_id, callId);
    } catch (error) {
      // The Chief drops a stale entry itself when the record answers closed.
      console.error(`run ${row.run_id}: wait ${callId} closed, but not taken off the user's list: ${describeError(error)}`);
    }
  }

  // Opens a waiting record for the agent's call (the tool, over
  // sessions.cos), lists it on the user's Chief, and sets the alarm for its
  // timeout.
  async openWaitFor(input: OpenWait, at: Date = new Date()): Promise<WaitRecord> {
    const row = this.held();
    if (isOver(row.state)) throw new Refusal(409, `run ${row.run_id} has ${row.state}`);
    const wait = openWait(this.ctx.storage.sql, input, this.facts(), at);
    if (wait.state === "open") await this.list(wait);
    await this.scheduleNext();
    return wait;
  }

  // The container's long poll of a held record (waits.ts): its result as
  // soon as it closes, marked delivered live in the same write; or, when
  // nothing came, whether the hold still lasts. A result already delivered
  // to another step is refused.
  async pollWait(callId: string, waitSeconds: number): Promise<PollReply> {
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const wait = readWait(this.ctx.storage.sql, callId);
      if (!wait) throw new Refusal(404, `no wait ${callId}`);
      if (wait.state === "ended") throw new Refusal(409, `the run finished before ${callId} was answered`);
      if (wait.state !== "open") {
        const taken = markDelivered(this.ctx.storage.sql, callId, "live", new Date()) || wait.deliveredBy === "live";
        if (!taken) throw new Refusal(409, `the result of ${callId} was delivered to another step`);
        return { closed: true, result: wait.result! };
      }
      const now = Date.now();
      const holdEnds = wait.holdUntil ? Date.parse(wait.holdUntil) : 0;
      if (now >= holdEnds) return { closed: false, holding: false };
      const until = Math.min(deadline, holdEnds);
      if (now >= until) return { closed: false, holding: true };
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.pollers.get(callId)?.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, until - now);
        const set = this.pollers.get(callId) ?? new Set();
        set.add(wake);
        this.pollers.set(callId, set);
      });
    }
  }

  private wakePollers(callId: string): void {
    for (const wake of [...(this.pollers.get(callId) ?? [])]) wake();
  }

  // Closes the call's record with its result: the user's reply (the reply
  // control) or a matching mail (the user's Chief). The record closes in one
  // write, so a second answer finds it closed and changes nothing. A held
  // container's poll takes the result at once; a parked run is delivered it
  // by the alarm, in a new container.
  async answer(callId: string, result: JsonObject, by: Extract<ClosedBy, "reply" | "mail">, at: Date = new Date()): Promise<Answered> {
    const row = this.held();
    const existing = readWait(this.ctx.storage.sql, callId);
    if (!existing) throw new Error(`run ${row.run_id} has no wait ${callId}`);
    if (existing.state !== "open") return { changed: false, wait: existing };
    const closed = closeWait(this.ctx.storage.sql, callId, result, by, at);
    if (!closed) return { changed: false, wait: readWait(this.ctx.storage.sql, callId)! };
    this.wakePollers(callId);
    await this.unlist(callId);
    await this.scheduleNext();
    return { changed: true, wait: closed };
  }

  // The reply control's Deliver again, for a closed record whose automatic
  // retries are spent.
  async deliverAgain(callId: string, at: Date = new Date()): Promise<WaitRecord> {
    const row = this.held();
    if (isOver(row.state)) throw new Error(`run ${row.run_id} has ${row.state}, so nothing more is delivered to it`);
    const wait = deliverAgain(this.ctx.storage.sql, callId, at);
    if (!wait) throw new Error(`wait ${callId} has no result waiting to be delivered`);
    await this.scheduleNext();
    return wait;
  }

  // The `sessions.cos` API for this run's container: its session
  // (sessions.ts), its waiting records and effect keys (waits.ts), and, for a
  // LinkedIn sitting, the page gate, its signals and what LinkedIn showed,
  // each sent on to the user's Chief naming this run (linkedin.ts).
  async sessions(request: Request): Promise<Response> {
    const row = this.held();
    const path = new URL(request.url).pathname;
    if (isLinkedInPath(path)) {
      const chief = this.chief();
      return handleLinkedInRequest(request, {
        page: (kind) => chief.linkedinPage(row.user_id, row.run_id, kind),
        signals: async (report) => unwrap(await chief.linkedinSignals(row.user_id, row.run_id, report)),
        event: async (report, screenshot) => unwrap(await chief.linkedinEvent(row.user_id, row.run_id, report, await this.keepScreenshot(screenshot))),
      });
    }
    if (!isWaitPath(path)) return handleSessionRequest(this.ctx.storage, row.user_id, request);
    return handleWaitRequest(request, {
      open: (input) => this.openWaitFor(input),
      poll: (callId, seconds) => this.pollWait(callId, seconds),
      claim: (key) => claimEffect(this.ctx.storage.sql, key, new Date()),
      record: (key, outcome) => recordEffect(this.ctx.storage.sql, key, outcome, new Date()),
    });
  }

  // A LinkedIn screenshot, sealed with the user's own key under their own
  // prefix (src/files.ts), at users/<user>/linkedin-screenshots/<run>/<id>;
  // or why it was not kept. An event is recorded either way, so a missing
  // bucket never holds up the stop rule.
  private async keepScreenshot(bytes: Uint8Array<ArrayBuffer> | undefined): Promise<{ key: string } | { note: string }> {
    if (!bytes) return { note: "no screenshot was sent" };
    const row = this.held();
    const store = await readFileStore(this.env);
    if (typeof store === "string") return { note: `the screenshot was not kept: ${store}` };
    const key = userFileKey(row.user_id, "linkedin-screenshots", `${row.run_id}/${crypto.randomUUID()}.${imageType(bytes) ?? "bin"}`);
    try {
      await putUserFile(store, row.user_id, key, bytes, new Date());
      return { key };
    } catch (error) {
      return { note: `the screenshot was not kept: ${describeError(error)}` };
    }
  }

  private hasStarted(): boolean {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM run_steps WHERE kind = 'start'").toArray()[0]!.n > 0;
  }

  // Sets the alarm for the next thing due: a queued start, a timeout, or a
  // delivery; none for a run that is over.
  private async scheduleNext(): Promise<void> {
    const row = this.row();
    if (!row || isOver(row.state)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const times: number[] = [];
    if (row.state === "running" && row.start_text !== null && !this.hasStarted()) times.push(Date.now());
    const waits = nextWaitTime(this.ctx.storage.sql, row.state === "parked");
    if (waits !== undefined) times.push(waits);
    if (times.length) await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...times)));
    else await this.ctx.storage.deleteAlarm();
  }

  // Whatever is due: timeouts first, then the queued start or one delivery.
  // Every error is caught here and the next alarm set, so Cloudflare's own
  // retries (at most six) are never what keeps a run going.
  override async alarm(): Promise<void> {
    // Alarms of one object never overlap, and only the alarm takes a step,
    // so this is a guard, not a path: try again shortly.
    if (this.stepping) {
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
      return;
    }
    try {
      if (!this.row() || isOver(this.row()!.state)) return;
      await this.recoverLostStep();
      const row = this.row();
      if (!row || isOver(row.state)) return;
      const now = new Date();
      for (const wait of dueTimeouts(this.ctx.storage.sql, now)) {
        if (closeWait(this.ctx.storage.sql, wait.callId, timedOutResult(wait, now), "timeout", now)) await this.unlist(wait.callId);
      }
      if (row.state === "running" && row.start_text !== null && !this.hasStarted()) {
        await this.takeStart(row.start_text);
      } else if (row.state === "parked") {
        const due = dueDelivery(this.ctx.storage.sql, now);
        if (due) await this.deliver(due);
      }
    } catch (error) {
      console.error(`run alarm: ${describeError(error)}`);
    } finally {
      await this.scheduleNext().catch((error) => console.error(`run alarm: the next alarm was not set: ${describeError(error)}`));
    }
  }

  // A step this instance is not taking, still open: the instance that took
  // it ended during it (its alarm's wall time ran out, or it was evicted),
  // so its container is gone too. A lost start ends the run, as a failed one
  // does; a lost delivery is counted failed and tried again, its run parked
  // if it had moved to running.
  private async recoverLostStep(): Promise<void> {
    const lost = this.ctx.storage.sql
      .exec<{ seq: number; kind: "start" | "resume"; call_id: string | null }>("SELECT seq, kind, call_id FROM run_steps WHERE ended_at IS NULL ORDER BY seq DESC LIMIT 1")
      .toArray()[0];
    if (!lost || this.stepping) return;
    const why = "the step was lost: the object's instance ended during it";
    this.endStep(lost.seq, "failed", why, null);
    if (lost.kind === "resume" && lost.call_id) markDeliveryFailed(this.ctx.storage.sql, lost.call_id, why, new Date());
    if (this.held().state !== "running") return;
    if (lost.kind === "start") {
      await this.fail();
      return;
    }
    this.park();
  }

  private beginStep(kind: "start" | "resume", callId: string | null, at: Date): number {
    return this.ctx.storage.sql
      .exec<{ seq: number }>("INSERT INTO run_steps (kind, call_id, image_tag, started_at) VALUES (?, ?, ?, ?) RETURNING seq", kind, callId, this.held().image_tag, at.toISOString())
      .toArray()[0]!.seq;
  }

  private endStep(seq: number, outcome: StepOutcome, detail: string | null, prompts: string | null, at: Date = new Date()): void {
    this.ctx.storage.sql.exec("UPDATE run_steps SET ended_at = ?, outcome = ?, detail = ?, prompts = COALESCE(?, prompts) WHERE seq = ?", at.toISOString(), outcome, detail, prompts, seq);
  }

  // One step in a container on the run's own tag: start it, record the
  // label the image reports, restore a browser run's state on a resume, run
  // `before` (a resume moves the run to running), send the step, save a
  // browser run's state when it stops to wait, stop the container whatever
  // happened. A restore that fails fails the step; a save that fails leaves
  // the state saved before, and the run parks.
  //
  // The owner-cost meter (T23) counts the container's time from a
  // container_runs row written just before it starts and closed just after
  // it stops. A tag the image map lacks is refused before that row; a row
  // that cannot be written refuses the step before the container starts, so
  // no container runs unmetered. A row that cannot be closed is left to the
  // every-minute sweep (endStrandedContainerRun).
  //
  // Step `seq` records the instance type its container starts as, just
  // before the start, how long the container took to answer once it has, and
  // why an image that answered was then refused (the run's page,
  // reply-control.ts).
  private async inContainer(seq: number, step: RunStep, before: () => void): Promise<{ started: AgentStarted; reply: RunReply }> {
    const row = this.held();
    const props = { run: row.run_id, user: row.user_id, object: this.ctx.id.toString() };
    const size = NO_BROWSER_SIZE;
    agentImage(this.ctx, row.image_tag);
    const metered: OpenContainerRun = { id: await recordContainerStart(this.env.DB, { userId: row.user_id, runId: row.run_id, size }, new Date()), userId: row.user_id, runId: row.run_id };
    try {
      this.ctx.storage.sql.exec("UPDATE run_steps SET size = ? WHERE seq = ?", size, seq);
      const sql = this.ctx.storage.sql;
      const started = await startAgent(
        this.ctx,
        { tag: row.image_tag, size, props, fetchers: cosFetchers(this.ctx.exports as unknown as Record<string, unknown>, props) },
        { onAnswered: (readyMs) => sql.exec("UPDATE run_steps SET ready_ms = ? WHERE seq = ?", readyMs, seq) },
      ).catch((error) => {
        sql.exec("UPDATE run_steps SET refusal = ? WHERE seq = ? AND ready_ms IS NOT NULL", describeError(error), seq);
        throw error;
      });
      try {
        this.recordPromptVersion(started.prompts);
        if (row.browser === 1 && "resume" in step) await restoreBrowserState(this.ctx);
        before();
        const reply = await sendStep(this.ctx, started, { id: row.run_id, user: row.user_id, type: row.type }, step);
        if (row.browser === 1 && reply.outcome === "waiting") {
          await saveBrowserState(this.ctx).catch((error) => console.error(`run ${row.run_id}: browser state not saved before its container stopped: ${describeError(error)}`));
        }
        return { started, reply };
      } finally {
        await stopAgent(this.ctx);
      }
    } finally {
      // After the container is stopped: by the step above, or by startAgent
      // itself when it fails once the container has started.
      await this.closeContainerRun(metered);
    }
  }

  // The agent stopped on a waiting call: its record is opened (the tool has
  // usually opened it already) and the run parks. A call that is no waiting
  // tool of this Worker's is refused, so a run never parks on a wait that
  // could not end.
  private async parkOn(call: WaitingCall): Promise<void> {
    const wait = openWait(this.ctx.storage.sql, { callId: call.callId, invocationId: call.invocationId, name: call.name, args: call.args as JsonObject }, this.facts(), new Date());
    this.park();
    if (wait.state === "open") {
      await this.list(wait).catch((error) => console.error(`run ${this.held().run_id}: wait ${call.callId} not listed on the user's Chief: ${describeError(error)}`));
    }
  }

  private async takeStart(text: string): Promise<void> {
    this.stepping = true;
    const seq = this.beginStep("start", null, new Date());
    let prompts: string | null = null;
    try {
      const { started, reply } = await this.inContainer(seq, { start: { text } }, () => undefined);
      prompts = started.prompts;
      if (reply.outcome === "waiting") {
        await this.parkOn(reply.waiting);
        this.endStep(seq, "waiting", `${reply.waiting.name} ${reply.waiting.callId}`, prompts);
      } else if (reply.outcome === "finished") {
        this.endStep(seq, "finished", reply.text ?? null, prompts);
        await this.finish();
      } else {
        this.endStep(seq, "failed", stepFailure(`${reply.error.kind}: ${reply.error.message}`), prompts);
        await this.fail();
      }
    } catch (error) {
      this.endStep(seq, "failed", describeError(error), prompts);
      if (this.held().state === "running") await this.fail();
    } finally {
      this.stepping = false;
    }
  }

  // Delivers a closed record's result. Until the agent has taken it, a
  // failure parks the run again and the delivery is tried again; once taken,
  // a run that stops on a call no waiting tool knows cannot go on, so it ends.
  private async deliver(wait: WaitRecord): Promise<void> {
    this.stepping = true;
    const seq = this.beginStep("resume", wait.callId, new Date());
    let prompts: string | null = null;
    const resume: RunStep = { resume: { invocationId: wait.invocationId, callId: wait.callId, name: wait.name, response: wait.result! } };
    try {
      let reply: RunReply;
      try {
        const done = await this.inContainer(seq, resume, () => this.resume());
        prompts = done.started.prompts;
        reply = done.reply;
        if (reply.outcome === "failed") throw new Error(`${reply.error.kind}: ${reply.error.message}`);
      } catch (error) {
        const why = stepFailure(describeError(error));
        if (this.held().state === "running") this.park();
        // Every model its task has saved is blocked by the user's settings:
        // the step fails at once, and is not tried again by itself.
        markDeliveryFailed(this.ctx.storage.sql, wait.callId, why, new Date(), !readBlockedNotice(why));
        this.endStep(seq, "failed", why, prompts);
        return;
      }
      markDelivered(this.ctx.storage.sql, wait.callId, "resume", new Date());
      try {
        if (reply.outcome === "waiting") {
          await this.parkOn(reply.waiting);
          this.endStep(seq, "waiting", `${reply.waiting.name} ${reply.waiting.callId}`, prompts);
        } else {
          this.endStep(seq, "finished", reply.text ?? null, prompts);
          await this.finish();
        }
      } catch (error) {
        this.endStep(seq, "failed", describeError(error), prompts);
        if (!isOver(this.held().state)) await this.fail();
      }
    } finally {
      this.stepping = false;
    }
  }

  // A failed close is logged, never thrown: the step's outcome is already
  // recorded, and the sweep closes the row.
  private async closeContainerRun(metered: OpenContainerRun): Promise<void> {
    try {
      await recordContainerStop(this.env.DB, metered, new Date());
    } catch (e) {
      console.error(`meter: container run ${metered.id} of run ${metered.runId} not closed; the sweep closes it: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // The every-minute sweep's (src/meter/container-runs.ts): ends this run's
  // container_runs row `id`, left open by a step whose object ended mid-step
  // or whose closing write failed. While a step is in its container the row
  // stays open. Otherwise a container still running here belongs to no step,
  // so it is stopped, and the row is closed at that moment; no other request
  // reaches the object meanwhile, so no new step starts beside it. A failure
  // is returned out of blockConcurrencyWhile, which would reset the object
  // on a throw, and thrown to the sweep, which tries again a minute later.
  async endStrandedContainerRun(id: number): Promise<StrandedEnd> {
    if (this.stepping) return "stepping";
    const row = this.held();
    const failed = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        await stopAgent(this.ctx);
        await recordContainerStop(this.env.DB, { id, userId: row.user_id, runId: row.run_id }, new Date());
        return undefined;
      } catch (e) {
        return e instanceof Error ? e : new Error(String(e));
      }
    });
    if (failed) throw failed;
    return "ended";
  }

  // A live check of one agent image tag (src/agent/image-checks.ts), in an
  // object of its own that holds no run, named for the check: the five names
  // answer its ping and nothing else, since a check has no user.
  async checkImage(tag: string): Promise<ImageCheck> {
    if (this.row()) throw new Error("a run's own object checks no image");
    const props = { run: this.ctx.id.name ?? this.ctx.id.toString(), object: this.ctx.id.toString() };
    return checkAgentImage(this.ctx, { tag, size: NO_BROWSER_SIZE, props, fetchers: cosFetchers(this.ctx.exports as unknown as Record<string, unknown>, props) });
  }

  // The storage check only (storage-check.ts): empties this object and
  // writes a parked run at the step before the last, so the next wake
  // upgrades it. Refused unless the object, by its name and by the run it
  // holds, is the check's own, so it can never empty a real run.
  seedStorageCheck(seed: StorageCheckSeed): AppliedStep[] {
    const existing = this.row();
    const named = this.ctx.id.name;
    if (
      !isStorageCheckUser(seed.userId) ||
      (named !== undefined && named !== runObjectName(seed.userId, seed.runId)) ||
      (existing && (existing.user_id !== seed.userId || existing.run_id !== seed.runId))
    ) {
      throw new Error("only the storage check's own runs are seeded");
    }
    if (RUN_STEPS.length < 2) throw new Error("the storage check needs at least two Run storage steps");
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      for (const { name } of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray()) {
        sql.exec(`DROP TABLE "${name}"`);
      }
    });
    upgradeStorage(this.ctx.storage, RUN_STEPS.slice(0, -1), () => new Date(seed.at));
    const sql = this.ctx.storage.sql;
    const seconds = new Date(seed.at).getTime() / 1000;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        "INSERT INTO run (only, run_id, user_id, type, state, image_tag, prompt_version, created_at, updated_at) VALUES (1, ?, ?, 'storage_check', 'parked', 'storage-check', 'storage-check', ?, ?)",
        seed.runId,
        seed.userId,
        seed.at,
        seed.at,
      );
      const state = { waiting: { kind: "ask_owner", question: "Continue the storage check?" } };
      sql.exec("INSERT INTO sessions (app_name, user_id, id, state, create_time, update_time) VALUES ('storage_check', ?, ?, ?, ?, ?)", seed.userId, seed.runId, JSON.stringify(state), seconds, seconds);
      const event = { id: "before-park", invocationId: "storage-check", author: "storage_check", timestamp: seconds, content: { role: "model", parts: [{ text: "Asked the owner; parking." }] }, actions: { stateDelta: state } };
      sql.exec(
        "INSERT INTO events (app_name, user_id, session_id, id, invocation_id, timestamp, event) VALUES ('storage_check', ?, ?, 'before-park', 'storage-check', ?, ?)",
        seed.userId,
        seed.runId,
        seconds,
        JSON.stringify(event),
      );
    });
    return appliedSteps(sql);
  }

  // The storage check only: ends this instance, so the next request wakes a
  // new one, which upgrades the storage in its constructor.
  evict(): void {
    this.ctx.abort("storage check: wake this object again");
  }
}
