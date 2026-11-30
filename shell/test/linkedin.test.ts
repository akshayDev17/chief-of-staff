// LinkedIn account safety (T26; src/objects/linkedin.ts), on the real Chief
// and Run objects: one sitting at a time, the LinkedIn switch, the page gate
// asked before every LinkedIn page load, each sitting's signals, the stop
// rule, the learning record and its cross-account counts. No LinkedIn page
// is loaded anywhere here, and no LinkedIn page is imitated: the container's
// reports are the plain JSON its scripts will send (T30), and a challenge's
// words are a placeholder, not a copy of any page.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runStub } from "../src/objects/chief";
import { alertTitle, claimSitting, L19_PAUSE_SECONDS, localTime, SITTING_START_SECONDS, readEventReport, readSignalReport, summarizeLearning, type LinkedInEvent, type Sitting } from "../src/objects/linkedin";
import type { Run } from "../src/objects/run";
import { addUser, at, refusal } from "./objects-fixture";
import { TAG } from "./run-fixture";
import { VAULT_KEY } from "./test-plugin";

const SITTING = "linkedin_sitting";
const WORDS = "placeholder words for a test, not a LinkedIn page";

const chiefOf = (userId: string) => env.CHIEF.getByName(userId);
const startSitting = (userId: string, when: Date) => chiefOf(userId).startSitting({ userId, type: SITTING, imageTag: TAG }, when);

// What a sitting's container sends to sessions.cos, through its own Run object.
async function send(userId: string, runId: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return runInDurableObject(runStub(env, userId, runId), async (run: Run) => {
    const response = await run.sessions(new Request(`http://sessions.cos${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    return { status: response.status, body: await response.json<Record<string, unknown>>() };
  });
}
const page = (userId: string, runId: string, kind: string) => send(userId, runId, "/v1/linkedin/page", { kind });
const shown = (userId: string, runId: string, event: Record<string, unknown>) => send(userId, runId, "/v1/linkedin/events", { words: WORDS, ...event });

// A one-pixel PNG: the screenshot a script would send, of no real page.
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const PNG_BASE64 = btoa(String.fromCharCode(...PNG));

describe("one LinkedIn sitting at a time", () => {
  it("starts a sitting as a browser run holding the user's one sitting slot, and refuses a second while it runs", async () => {
    const userId = await addUser();
    const first = await startSitting(userId, at(0));
    expect(first).toMatchObject({ type: SITTING, state: "running", browser: true });
    expect(await chiefOf(userId).linkedin(userId, at(1))).toMatchObject({ sittingRun: first.runId, allowed: true });
    expect(await refusal(startSitting(userId, at(1)))).toBe(`a LinkedIn sitting is already running (run ${first.runId}); one sitting at a time uses the LinkedIn browser`);
    expect((await chiefOf(userId).runs(userId)).map((r) => r.runId)).toEqual([first.runId]);
    expect((await chiefOf(userId).linkedinRecord(userId)).sittings.map((s) => s.runId)).toEqual([first.runId]);
  });

  it("frees the slot when the sitting's run ends, closing its signal row, and records the gap to the next", async () => {
    const userId = await addUser();
    const first = await startSitting(userId, at(0));
    await runStub(env, userId, first.runId).fail(at(10));
    expect(await chiefOf(userId).linkedin(userId, at(11))).toMatchObject({ sittingRun: null });
    const second = await startSitting(userId, at(40));
    const [newest, oldest] = (await chiefOf(userId).linkedinRecord(userId)).sittings;
    expect(oldest).toMatchObject({ runId: first.runId, endedAt: at(10).toISOString(), endedHow: "failed", gapSeconds: null });
    expect(newest).toMatchObject({ runId: second.runId, endedAt: null, gapSeconds: 30 * 60 });
  });

  it("frees a slot whose run ended without telling the Chief, when the next sitting asks", async () => {
    const userId = await addUser();
    const first = await startSitting(userId, at(0));
    await runStub(env, userId, first.runId).finish(at(5));
    // As if the run's end never reached the Chief.
    await runInDurableObject(chiefOf(userId), (_, state) => {
      state.storage.sql.exec("UPDATE linkedin SET sitting_run = ?", first.runId);
      state.storage.sql.exec("UPDATE sittings SET ended_at = NULL, ended_how = NULL");
    });
    const second = await startSitting(userId, at(20));
    expect(second.runId).not.toBe(first.runId);
    const old = (await chiefOf(userId).linkedinRecord(userId)).sittings.find((s) => s.runId === first.runId);
    expect(old).toMatchObject({ endedAt: at(5).toISOString(), endedHow: "finished" });
  });

  it("keeps the slot of a sitting whose run is still starting, and frees it as lost only after the start bound", async () => {
    const userId = await addUser();
    const startingRun = crypto.randomUUID();
    // The first start has claimed the slot and its Run.begin has not written the run yet.
    await runInDurableObject(chiefOf(userId), (_, state) => claimSitting(state.storage.sql, startingRun, at(0)));
    expect(await runStub(env, userId, startingRun).record()).toBeNull();
    expect(await refusal(startSitting(userId, at(1)))).toBe(`a LinkedIn sitting is already running (run ${startingRun}); one sitting at a time uses the LinkedIn browser`);
    expect(await chiefOf(userId).linkedin(userId, at(1))).toMatchObject({ sittingRun: startingRun });
    const late = new Date(at(0).getTime() + (SITTING_START_SECONDS + 1) * 1000);
    const next = await startSitting(userId, late);
    const lost = (await chiefOf(userId).linkedinRecord(userId)).sittings.find((s) => s.runId === startingRun);
    expect(lost).toMatchObject({ endedHow: "lost" });
    expect(await chiefOf(userId).linkedin(userId, late)).toMatchObject({ sittingRun: next.runId });
  });

  it("takes no slot for a sitting its Run object refuses", async () => {
    const userId = await addUser();
    expect(await refusal(chiefOf(userId).startSitting({ userId, type: SITTING, imageTag: "" }, at(0)))).toBe("a run starts with a type and an image tag");
    expect(await chiefOf(userId).linkedin(userId, at(1))).toMatchObject({ sittingRun: null });
    expect((await chiefOf(userId).linkedinRecord(userId)).sittings).toEqual([]);
  });

  it("ends a run that is no sitting without touching the slot", async () => {
    const userId = await addUser();
    const sitting = await startSitting(userId, at(0));
    const other = await chiefOf(userId).startRun({ userId, type: "proof", imageTag: TAG }, at(1));
    await runStub(env, userId, other.runId).finish(at(2));
    expect(await chiefOf(userId).linkedin(userId, at(3))).toMatchObject({ sittingRun: sitting.runId });
  });
});

describe("the page gate and the LinkedIn switch", () => {
  it("counts every page by kind on the sitting's row before it loads", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    expect(await page(userId, runId, "search")).toEqual({ status: 200, body: { go: true, pages: { search: 1 } } });
    await page(userId, runId, "job");
    expect(await page(userId, runId, "job")).toEqual({ status: 200, body: { go: true, pages: { search: 1, job: 2 } } });
    expect((await chiefOf(userId).linkedinRecord(userId)).sittings[0]!.pages).toEqual({ search: 1, job: 2 });
  });

  it("switched off mid-sitting, refuses the sitting's next page and starts no new sitting; switched on, both go again", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    await page(userId, runId, "search");
    expect(await chiefOf(userId).setLinkedInSwitch(userId, false, at(1))).toMatchObject({ switchOn: false, switchBy: "you", allowed: false, why: "the LinkedIn switch is off" });
    expect(await page(userId, runId, "job")).toEqual({ status: 409, body: { go: false, why: "the LinkedIn switch is off" } });
    const row = (await chiefOf(userId).linkedinRecord(userId)).sittings[0]!;
    expect(row).toMatchObject({ pages: { search: 1 }, refused: "the LinkedIn switch is off" });
    await runStub(env, userId, runId).finish(at(2));
    expect(await refusal(startSitting(userId, at(3)))).toBe("no LinkedIn sitting starts: the LinkedIn switch is off");
    await chiefOf(userId).setLinkedInSwitch(userId, true, at(4));
    const next = await startSitting(userId, at(5));
    expect((await page(userId, next.runId, "search")).status).toBe(200);
  });

  it("refuses a page to a run that is no sitting, or whose sitting ended", async () => {
    const userId = await addUser();
    const proof = await chiefOf(userId).startRun({ userId, type: "proof", imageTag: TAG }, at(0));
    expect(await page(userId, proof.runId, "search")).toEqual({ status: 409, body: { go: false, why: "this run is not a LinkedIn sitting" } });
    const sitting = await startSitting(userId, at(1));
    await runStub(env, userId, sitting.runId).finish(at(2));
    expect(await chiefOf(userId).linkedinPage(userId, sitting.runId, "search", at(3))).toEqual({ go: false, why: "this sitting has ended" });
  });

  it("refuses a page kind it does not know, and any method but POST", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    expect(await page(userId, runId, "feed")).toMatchObject({ status: 400, body: { error: expect.stringContaining("kind is one of search, job") } });
    const got = await runInDurableObject(runStub(env, userId, runId), (run: Run) => run.sessions(new Request("http://sessions.cos/v1/linkedin/page")));
    expect(got.status).toBe(405);
  });
});

describe("the signals of a sitting", () => {
  it("records the session, the exit check and the browser on the sitting's row", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    const reported = await send(userId, runId, "/v1/linkedin/signals", {
      session: { ageSeconds: 7200, signedIn: true },
      exit: { result: "passed", address: "203.0.113.7", place: "Pune, Maharashtra" },
      browser: { version: "131.0.6778.85", windowSize: "1280x800", locale: "en-IN", timeZone: "Asia/Kolkata" },
    });
    expect(reported.status).toBe(200);
    const row = (await chiefOf(userId).linkedinRecord(userId)).sittings[0]!;
    expect(row).toMatchObject({
      session: { ageSeconds: 7200, signedIn: true },
      exit: { result: "passed", address: "203.0.113.7", place: "Pune, Maharashtra" },
      browser: { version: "131.0.6778.85", windowSize: "1280x800", locale: "en-IN", timeZone: "Asia/Kolkata" },
      outreachSent: null,
      easyApplySubmitted: null,
    });
    // A part left out is kept.
    await send(userId, runId, "/v1/linkedin/signals", { exit: { result: "failed" } });
    expect((await chiefOf(userId).linkedinRecord(userId)).sittings[0]).toMatchObject({ session: { ageSeconds: 7200 }, exit: { result: "failed", address: null }, browser: { locale: "en-IN" } });
  });

  it("refuses a malformed report, and signals for a sitting that ended", async () => {
    expect(() => readSignalReport({})).toThrow("the body reports at least one of session, exit, browser");
    expect(() => readSignalReport({ browser: { version: "131", windowSize: "big", locale: "en", timeZone: "Asia/Kolkata" } })).toThrow("browser.windowSize is <width>x<height>");
    expect(() => readSignalReport({ browser: { version: "131", windowSize: "1280x800", locale: "en", timeZone: "Mars/Olympus" } })).toThrow("browser.timeZone is an IANA time zone");
    expect(() => readSignalReport({ session: { ageSeconds: -1, signedIn: true } })).toThrow("session is {ageSeconds");
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    await runStub(env, userId, runId).finish(at(1));
    expect(await send(userId, runId, "/v1/linkedin/signals", { exit: { result: "passed" } })).toEqual({ status: 409, body: { error: "this sitting has ended" } });
  });

  it("gives the local time of day in the browser's time zone, or UTC before it is known", () => {
    expect(localTime("2026-11-01T10:05:00.000Z", "Asia/Kolkata")).toBe("15:35 Asia/Kolkata");
    expect(localTime("2026-11-01T10:05:00.000Z", null)).toBe("10:05 UTC");
  });
});

describe("the stop rule", () => {
  it("a captcha in the agent's work stops all LinkedIn work before the next page load, until solved; then a day's pause", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    await page(userId, runId, "job");
    const got = await shown(userId, runId, { kind: "captcha", during: "agent", url: "https://www.example.com/a", jobUrl: "https://www.example.com/job/1", action: "opening a job page" });
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ stopped: true, event: { kind: "captcha", during: "agent", words: WORDS, jobUrl: "https://www.example.com/job/1", stop: "solve", closedAt: null } });
    const why = `${alertTitle("captcha")}: LinkedIn showed “${WORDS}”`;
    expect(await page(userId, runId, "job")).toEqual({ status: 409, body: { go: false, why } });
    const state = await chiefOf(userId).linkedin(userId, at(30));
    expect(state).toMatchObject({ switchOn: true, allowed: false, why });
    expect(state.stops.map((s) => s.kind)).toEqual(["captcha"]);
    await runStub(env, userId, runId).finish(at(31));
    expect(await refusal(startSitting(userId, at(32)))).toBe(`no LinkedIn sitting starts: ${why}`);
    const eventId = state.stops[0]!.id;
    const solvedAt = at(40);
    const after = await chiefOf(userId).markLinkedInSolved(userId, eventId, solvedAt);
    const until = new Date(solvedAt.getTime() + L19_PAUSE_SECONDS * 1000).toISOString();
    expect(after).toEqual({ ok: expect.objectContaining({ stops: [], pausedUntil: until, allowed: false, why: `LinkedIn work is paused until ${until}, a day after the captcha you solved` }) });
    expect(await refusal(startSitting(userId, at(50)))).toContain("no LinkedIn sitting starts: LinkedIn work is paused until");
    const dayLater = new Date(Date.parse(until) + 1000);
    expect((await startSitting(userId, dayLater)).state).toBe("running");
  });

  it("a restriction notice turns the switch off, and LinkedIn stays off until the user turns it back on", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    expect((await shown(userId, runId, { kind: "restriction", during: "agent" })).body).toMatchObject({ stopped: true, event: { stop: "switch" } });
    expect(await chiefOf(userId).linkedin(userId, at(1))).toMatchObject({ switchOn: false, switchBy: "stop rule", allowed: false });
    expect(await chiefOf(userId).markLinkedInSolved(userId, 1, at(2))).toMatchObject({ refused: { status: 404 } });
    const on = await chiefOf(userId).setLinkedInSwitch(userId, true, at(3));
    expect(on).toMatchObject({ switchOn: true, switchBy: "you", stops: [], allowed: true });
    const event = (await chiefOf(userId).linkedinRecord(userId)).events[0]!;
    expect(event).toMatchObject({ closedAt: at(3).toISOString(), closedHow: "you turned LinkedIn back on" });
  });

  it("every challenge kind stops the agent's work; a sign-in request and an unexpected page stop nothing", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    for (const kind of ["sign_in_request", "unexpected_page"]) {
      expect((await shown(userId, runId, { kind, during: "agent" })).body).toMatchObject({ stopped: false, event: { stop: null } });
    }
    expect((await page(userId, runId, "search")).status).toBe(200);
    for (const [kind, stop] of [
      ["security_check", "solve"],
      ["verification_code", "solve"],
      ["unusual_activity", "switch"],
      ["easy_apply_pause", "switch"],
      ["limit_warning", "switch"],
      ["suspension", "switch"],
    ]) {
      expect((await shown(userId, runId, { kind, during: "agent" })).body).toMatchObject({ stopped: true, event: { kind, stop } });
    }
    expect((await page(userId, runId, "search")).status).toBe(409);
  });

  it("a check during the user's own sign-in is part of signing in: recorded, with nothing stopped", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    for (const kind of ["verification_code", "captcha", "security_check"]) {
      expect((await shown(userId, runId, { kind, during: "sign_in" })).body).toMatchObject({ stopped: false, event: { kind, during: "sign_in", stop: null } });
    }
    expect(await chiefOf(userId).linkedin(userId, at(1))).toMatchObject({ allowed: true, stops: [] });
    expect((await page(userId, runId, "search")).status).toBe(200);
    expect((await chiefOf(userId).linkedinRecord(userId)).lessons.map((l) => l.preceded.kind)).toEqual(["verification_code", "captcha", "security_check"]);
  });

  it("refuses an event with no words, an unknown kind, or a screenshot that is no image", () => {
    expect(() => readEventReport({ kind: "captcha", during: "agent", words: " " })).toThrow("words, the page's own words, is a string of 1 to");
    expect(() => readEventReport({ kind: "feed", during: "agent", words: "x" })).toThrow("kind is one of");
    expect(() => readEventReport({ kind: "captcha", during: "later", words: "x" })).toThrow("during is one of agent, sign_in");
    expect(() => readEventReport({ kind: "captcha", during: "agent", words: "x", screenshot: btoa("not an image") })).toThrow("a screenshot is a PNG or JPEG");
    expect(() => readEventReport({ kind: "captcha", during: "agent", words: "x", jobUrl: "javascript:alert(1)" })).toThrow("jobUrl is an http or https address");
  });
});

describe("screenshots", () => {
  it("records the event with the reason when its screenshot cannot be kept, so the stop never waits on storage", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    const got = await shown(userId, runId, { kind: "captcha", during: "agent", screenshot: PNG_BASE64 });
    expect(got.body).toMatchObject({ stopped: true, event: { screenshot: null, screenshotNote: "the screenshot was not kept: the vault key VAULT_KEY is not set, so files.cos cannot seal a file" } });
    expect((await shown(userId, runId, { kind: "unexpected_page", during: "agent" })).body).toMatchObject({ event: { screenshotNote: "no screenshot was sent" } });
  });

  it("seals the screenshot under the user's own prefix when the vault key and bucket are there", async () => {
    const userId = await addUser();
    const { runId } = await startSitting(userId, at(0));
    const got = await runInDurableObject(runStub(env, userId, runId), async (run: Run) => {
      (run as unknown as { env: Record<string, unknown> }).env.VAULT_KEY = VAULT_KEY;
      try {
        const response = await run.sessions(
          new Request("http://sessions.cos/v1/linkedin/events", { method: "POST", body: JSON.stringify({ kind: "unexpected_page", during: "agent", words: WORDS, screenshot: PNG_BASE64 }) }),
        );
        return response.json<{ event: LinkedInEvent }>();
      } finally {
        delete (run as unknown as { env: Record<string, unknown> }).env.VAULT_KEY;
      }
    });
    expect(got.event.screenshot).toMatch(new RegExp(`^users/${userId}/linkedin-screenshots/${runId}/[0-9a-f-]{36}\\.png$`));
    const stored = await env.FILES.get(got.event.screenshot!);
    expect(stored?.customMetadata).toEqual({ seal: "aes-256-gcm-v1" });
    // Sealed: the stored bytes are not the image's.
    expect(new Uint8Array(await stored!.arrayBuffer()).slice(0, 4)).not.toEqual(PNG.slice(0, 4));
  });
});

describe("the learning record", () => {
  it("keeps, for each challenge, what preceded it: the sittings before, the exit address, the local time and the action", async () => {
    const userId = await addUser();
    const first = await startSitting(userId, at(0));
    await send(userId, first.runId, "/v1/linkedin/signals", { exit: { result: "passed", address: "203.0.113.7", place: "Pune" } });
    await page(userId, first.runId, "search");
    await runStub(env, userId, first.runId).finish(at(5));
    const second = await startSitting(userId, at(30));
    await send(userId, second.runId, "/v1/linkedin/signals", {
      exit: { result: "passed", address: "203.0.113.9", place: "Nagpur" },
      browser: { version: "131.0.6778.85", windowSize: "1280x800", locale: "en-IN", timeZone: "Asia/Kolkata" },
    });
    await runInDurableObject(chiefOf(userId), async (chief) => {
      await chief.linkedinEvent(userId, second.runId, { kind: "security_check", during: "agent", words: WORDS, action: "running the search" }, { note: "no screenshot was sent" }, at(35));
    });
    const [lesson] = (await chiefOf(userId).linkedinRecord(userId)).lessons;
    expect(lesson!.preceded).toMatchObject({
      kind: "security_check",
      during: "agent",
      at: at(35).toISOString(),
      localTime: "16:05 Asia/Kolkata",
      action: "running the search",
      exit: { address: "203.0.113.9", place: "Nagpur" },
    });
    expect(lesson!.preceded.sittings.map((s) => [s.runId, s.exit.address])).toEqual([
      [second.runId, "203.0.113.9"],
      [first.runId, "203.0.113.7"],
    ]);
  });

  it("adds counts and kinds, never a user, across accounts in D1", async () => {
    const day = "2026-11-02";
    const before = await env.DB.prepare("SELECT what, count FROM linkedin_counts WHERE day = ? ORDER BY what").bind(day).all();
    expect(before.results).toEqual([]);
    const userId = await addUser();
    const when = (m: number) => new Date(Date.UTC(2026, 10, 2, 9, m));
    const { runId } = await startSitting(userId, when(0));
    await chiefOf(userId).linkedinPage(userId, runId, "search", when(1));
    await chiefOf(userId).linkedinPage(userId, runId, "job", when(2));
    await chiefOf(userId).linkedinEvent(userId, runId, { kind: "captcha", during: "sign_in", words: WORDS }, { note: "no screenshot was sent" }, when(3));
    await chiefOf(userId).linkedinEvent(userId, runId, { kind: "limit_warning", during: "agent", words: WORDS }, { note: "no screenshot was sent" }, when(4));
    await runStub(env, userId, runId).finish(when(5));
    const after = await env.DB.prepare("SELECT what, count FROM linkedin_counts WHERE day = ? ORDER BY what").bind(day).all<{ what: string; count: number }>();
    expect(after.results).toEqual([
      { what: "events:captcha:sign_in", count: 1 },
      { what: "events:limit_warning:agent", count: 1 },
      { what: "pages:job", count: 1 },
      { what: "pages:search", count: 1 },
      { what: "sittings", count: 1 },
      { what: "stops:limit_warning", count: 1 },
    ]);
    const columns = await env.DB.prepare("SELECT name FROM pragma_table_info('linkedin_counts')").all<{ name: string }>();
    expect(columns.results.map((c) => c.name)).toEqual(["day", "what", "count"]);
  });

  it("summarizes what the account taught us: what changed, what was seen, and caps the owner may want lowered", () => {
    const sitting = (runId: string, startedAt: string, version: string, place: string, pages: Sitting["pages"]): Sitting => ({
      runId,
      startedAt,
      endedAt: null,
      endedHow: null,
      gapSeconds: null,
      pages,
      refused: null,
      session: { ageSeconds: 3600, signedIn: true },
      exit: { result: "passed", address: `203.0.113.${runId.length}`, place },
      browser: { version, windowSize: "1280x800", locale: "en-IN", timeZone: "Asia/Kolkata" },
      outreachSent: null,
      easyApplySubmitted: null,
    });
    const event = (kind: LinkedInEvent["kind"], during: LinkedInEvent["during"], stop: LinkedInEvent["stop"]): LinkedInEvent => ({
      id: 1,
      runId: "a",
      at: "2026-11-01T10:00:00.000Z",
      kind,
      during,
      words: WORDS,
      pageUrl: null,
      jobUrl: null,
      action: null,
      screenshot: null,
      screenshotNote: null,
      stop,
      closedAt: null,
      closedHow: null,
    });
    const quiet = summarizeLearning([sitting("a", "2026-11-01T09:00:00.000Z", "131", "Pune", { search: 1 })], [], null);
    expect(quiet).toEqual({
      since: null,
      sittings: 1,
      changed: [],
      seen: ["1 sitting, 1 page loaded (search 1)", "1 exit address used", "session age at the start: 1 hour", "LinkedIn showed no prompt or warning"],
      caps: ["No challenge during the agent's work, so no cap to lower on this evidence"],
    });
    const busy = summarizeLearning(
      [sitting("a", "2026-11-01T09:00:00.000Z", "131", "Pune", { search: 1, job: 3 }), sitting("bb", "2026-11-02T09:00:00.000Z", "132", "Nagpur", { job: 2 })],
      [event("captcha", "sign_in", null), event("easy_apply_pause", "agent", "switch")],
      null,
    );
    expect(busy.changed).toEqual(["Browser version changed between sittings: 131 → 132", "Exit place changed between sittings: Pune → Nagpur"]);
    expect(busy.seen).toContain("2 sittings, 6 pages loaded (search 1, job 5)");
    expect(busy.seen).toContain("captcha during your own sign-in: 1");
    expect(busy.seen).toContain("Easy Apply pause during the agent's work: 1");
    expect(busy.caps).toEqual(["Consider lowering L2, Easy Apply applications per day and the gap between them"]);
    // Every word of a page stays out of the summary.
    expect(JSON.stringify(busy)).not.toContain(WORDS);
  });
});
