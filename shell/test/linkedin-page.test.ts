// Admin · Runs' LinkedIn card and a sitting's own section (T26;
// src/objects/reply-control.ts), through the Worker with Access: the switch
// acting in place, a stop's alert with its direct action, the day's pause,
// each sitting's signals, the screenshot served from the user's own sealed
// files, and the learning record's summary. No LinkedIn page is loaded or
// imitated: what a sitting reports goes straight to the user's Chief.
import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileStore } from "../src/agent/cos";
import { putUserFile, userFileKey } from "../src/files";
import worker from "../src/index";
import { runStub } from "../src/objects/chief";
import { alertTitle } from "../src/objects/linkedin";
import { ENV, generateKey, serveCerts, signToken, type TestKey } from "./access-fixture";
import { at } from "./objects-fixture";
import { TAG } from "./run-fixture";
import { userFor, VAULT_KEY } from "./test-plugin";

const BASE = "https://shell.test/chief-of-staff/admin/runs";
const WORDS = "placeholder words for a test, not a LinkedIn page";
let key: TestKey;
let userId: string;

beforeAll(async () => {
  key = await generateKey("kid-linkedin-page");
});
beforeEach(async () => {
  userId = (await userFor("linkedin-page-sub")).id;
});

const send = async (url: string, init: RequestInit = {}): Promise<Response> => {
  serveCerts(() => [key]);
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await signToken(key, { sub: "linkedin-page-sub", email: "linkedin-page-sub@example.com" }));
  return worker.fetch(new Request(url, { ...init, headers, redirect: "manual" }), { ...env, ...ENV, VAULT_KEY });
};
const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  send(BASE, { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://shell.test", ...headers } });

const chief = () => env.CHIEF.getByName(userId);

describe("Admin · Runs' LinkedIn card", () => {
  it("shows the switch on and no sittings, and turns LinkedIn off and on in place, with no reload", async () => {
    const home = await (await send(BASE)).text();
    expect(home).toContain('<section class="card" id="linkedin"><h2>LinkedIn</h2>');
    expect(home).toContain("<strong>LinkedIn switch:</strong> On.");
    expect(home).toContain(">Turn LinkedIn off</button>");
    expect(home).toContain("No sittings yet.");
    expect(home).toContain("data-in-page");
    expect(home).toContain('headers: { "x-in-page": "1" }');

    const off = await post({ action: "linkedin-switch", on: "0", view: "home" }, { "x-in-page": "1" });
    expect(off.status).toBe(200);
    const card = await off.text();
    expect(card.startsWith('<section class="card" id="linkedin">')).toBe(true);
    expect(card).toContain("<strong>LinkedIn switch:</strong> Off.");
    expect(card).toContain(">Turn LinkedIn on</button>");
    expect(await chief().linkedin(userId)).toMatchObject({ switchOn: false, switchBy: "you" });

    // Without script, the form posts and comes back to the card.
    const on = await post({ action: "linkedin-switch", on: "1", view: "home" });
    expect(on.status).toBe(303);
    expect(on.headers.get("location")).toBe("https://shell.test/chief-of-staff/admin/runs#linkedin");
    expect(await chief().linkedin(userId)).toMatchObject({ switchOn: true });

    const bad = await post({ action: "linkedin-switch", on: "maybe", view: "home" }, { "x-in-page": "1" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("Turn LinkedIn on or off.");
  });

  it("shows a stop's alert with what LinkedIn showed and its direct action; solved, a day's pause; and a sitting's signals and screenshot", async () => {
    const sitting = await chief().startSitting({ userId, type: "linkedin_sitting", imageTag: TAG }, at(0));
    await chief().linkedinPage(userId, sitting.runId, "search", at(1));
    await chief().linkedinSignals(userId, sitting.runId, {
      session: { ageSeconds: 3600, signedIn: true },
      exit: { result: "passed", address: "203.0.113.7", place: "Pune, Maharashtra" },
      browser: { version: "131.0.6778.85", windowSize: "1280x800", locale: "en-IN", timeZone: "Asia/Kolkata" },
    });
    const store = await readFileStore({ DB: env.DB, FILES: env.FILES, VAULT_KEY });
    if (typeof store === "string") throw new Error(store);
    const shot = userFileKey(userId, "linkedin-screenshots", `${sitting.runId}/test.png`);
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    await putUserFile(store, userId, shot, png, at(2));
    const recorded = await chief().linkedinEvent(userId, sitting.runId, { kind: "security_check", during: "agent", words: WORDS, jobUrl: "https://www.example.com/job/1" }, { key: shot }, at(3));
    if (!("ok" in recorded)) throw new Error("not recorded");
    const eventId = recorded.ok.event.id;

    const home = await (await send(BASE)).text();
    expect(home).toContain(`<strong>${alertTitle("security_check")}</strong><br>LinkedIn showed: “${WORDS}”.`);
    expect(home).toContain('Job page: <a href="https://www.example.com/job/1"');
    expect(home).toContain(">I solved it in the remote view</button>");
    expect(home).toContain("A sitting is running:");
    expect(home).toContain("search 1");
    expect(home).toContain("203.0.113.7");
    expect(home).toContain("Chrome 131.0.6778.85 · 1280x800 · en-IN · Asia/Kolkata");
    expect(home).toContain("What the account taught us");
    expect(home).toContain("Consider lowering L5, LinkedIn pages per day, and L4, sittings per day");

    const runPage = await (await send(`${BASE}?run=${sitting.runId}`)).text();
    expect(runPage).toContain('<section class="card" id="sitting"><h2>LinkedIn sitting</h2>');
    expect(runPage).toContain("security check");
    expect(runPage).toContain("open: all LinkedIn work is stopped");
    expect(runPage).toContain(`?run=${sitting.runId}&amp;screenshot=${eventId}">Screenshot</a>`);

    const image = await send(`${BASE}?run=${sitting.runId}&screenshot=${eventId}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(png);
    expect((await send(`${BASE}?run=${sitting.runId}&screenshot=999`)).status).toBe(404);

    const solved = await post({ action: "linkedin-solved", event: String(eventId), view: sitting.runId }, { "x-in-page": "1" });
    expect(solved.status).toBe(200);
    const card = await solved.text();
    expect(card.startsWith('<section class="card" id="sitting">')).toBe(true);
    expect(card).not.toContain("I solved it in the remote view");
    expect(card).toContain("LinkedIn work is paused until");
    expect(card).toContain("ended");
    expect(await chief().linkedin(userId)).toMatchObject({ stops: [], allowed: false });

    await runStub(env, userId, sitting.runId).finish(at(4));
    const again = await post({ action: "linkedin-solved", event: "999999", view: "home" }, { "x-in-page": "1" });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("That is not a security check, captcha or code request that stopped LinkedIn.");
  });

  it("acts only for the signed-in user, from their own pages", async () => {
    expect((await post({ action: "linkedin-switch", on: "0", view: "not-a-run" }, { origin: "https://elsewhere.example" })).status).toBe(403);
    const foreign = await post({ action: "linkedin-switch", on: "0", view: crypto.randomUUID() }, { "x-in-page": "1" });
    expect(foreign.status).toBe(400);
    expect(await foreign.text()).toContain("That is not one of your runs.");
    expect(await chief().linkedin(userId)).toMatchObject({ switchOn: true });
  });
});
