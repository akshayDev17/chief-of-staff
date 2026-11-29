// The email wait (T22): whether a mail is the one a waiting run expects
// (src/mail/match.ts), the user's Chief giving a mail to the oldest waiting
// run that expects it (src/objects/chief.ts), and Cloudflare Email Routing's
// messages through the Worker's email handler (src/mail/routed.ts), end to
// end: a made-up mail with a code wakes a parked run, which finishes with
// the code; a mail that does not match leaves it parked.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { matchMail, readMailExpect, senderExpected, type Mail, type MailWait } from "../src/mail/match";
import { cloudflareSaysDmarcPass, MAX_ROUTED_BYTES } from "../src/mail/routed";
import { addUser } from "./objects-fixture";
import { failed, finished, finishedWith, openWaitIn, parked, runWith, USER, waiting, type Agent } from "./run-fixture";

beforeEach(() => addUser(USER));

const opened = "2026-11-29T10:00:00.000Z";
const wait = (over: Partial<MailWait> = {}): MailWait => ({ kind: "code", expects: { from: ["owner@example.com"] }, openedAt: opened, timeoutAt: "2026-11-29T11:00:00.000Z", ...over });
const mail = (over: Partial<Mail> = {}): Mail => ({
  from: "owner@example.com",
  to: "cos@app.example",
  subject: "test code 4821",
  text: "Your code is in the subject.",
  receivedAt: "2026-11-29T10:05:00.000Z",
  senderVerified: true,
  ...over,
});

describe("a mail against a wait", () => {
  it("matches a verified sender the run expects, inside the window, and delivers the code, never the subject or the body", () => {
    expect(matchMail(mail(), wait())).toEqual({
      matched: true,
      result: { status: "received", from: "owner@example.com", received_at: "2026-11-29T10:05:00.000Z", code: "4821" },
    });
  });

  it("finds the code in the body when the subject has none, and takes 4 to 8 digits only", () => {
    expect(matchMail(mail({ subject: "Verify", text: "Use 739204 to sign in." }), wait())).toMatchObject({ result: { code: "739204" } });
    expect(matchMail(mail({ subject: "Verify", text: "Call 123 or 2026-11-29." }), wait())).toEqual({ matched: false, why: "no code" });
  });

  it("refuses an unverified sender, an unexpected one, one outside the window, and a subject without the run's words", () => {
    expect(matchMail(mail({ senderVerified: false }), wait())).toEqual({ matched: false, why: "sender not verified" });
    expect(matchMail(mail({ from: "someone@else.example" }), wait())).toEqual({ matched: false, why: "sender not expected" });
    expect(matchMail(mail({ receivedAt: "2026-11-29T09:59:59.000Z" }), wait())).toEqual({ matched: false, why: "outside the window" });
    expect(matchMail(mail({ receivedAt: "2026-11-29T11:00:01.000Z" }), wait())).toEqual({ matched: false, why: "outside the window" });
    expect(matchMail(mail(), wait({ expects: { from: ["owner@example.com"], subject: "Test Code" } }))).toMatchObject({ matched: true });
    expect(matchMail(mail(), wait({ expects: { from: ["owner@example.com"], subject: "portal" } }))).toEqual({ matched: false, why: "subject not expected" });
  });

  it("takes a domain's subdomains, but an address only exactly", () => {
    expect(senderExpected("Codes@Mail.Portal.example", { from: ["portal.example"] })).toBe(true);
    expect(senderExpected("codes@evilportal.example", { from: ["portal.example"] })).toBe(false);
    expect(senderExpected("other@example.com", { from: ["owner@example.com"] })).toBe(false);
  });

  it("delivers a link only on an expected sender's domain, and a confirmation as the mail alone", () => {
    const links = mail({ from: "no-reply@portal.example", text: "Click https://tracker.example/x or https://jobs.portal.example/verify?t=1." });
    expect(matchMail(links, wait({ kind: "link", expects: { from: ["portal.example"] } }))).toMatchObject({ result: { link: "https://jobs.portal.example/verify?t=1" } });
    expect(matchMail(mail({ from: "no-reply@portal.example", text: "https://tracker.example/x" }), wait({ kind: "link", expects: { from: ["portal.example"] } }))).toEqual({ matched: false, why: "no link" });
    expect(matchMail(mail(), wait({ kind: "mail" }))).toEqual({ matched: true, result: { status: "received", from: "owner@example.com", received_at: "2026-11-29T10:05:00.000Z" } });
  });

  it("checks what a run expects: senders as addresses or domains, made lowercase", () => {
    expect(readMailExpect({ from: ["Owner@Example.com", "example.org", "example.org"], subject: "  code " })).toEqual({ from: ["owner@example.com", "example.org"], subject: "code" });
    expect(() => readMailExpect({ from: [] })).toThrow("from 1 to 10 senders");
    expect(() => readMailExpect({ from: ["not a domain"] })).toThrow("is not an email address or a domain");
    expect(() => readMailExpect("owner@example.com")).toThrow("is an object");
  });
});

describe("Cloudflare's Authentication-Results", () => {
  const h = (...values: string[]) => values.map((value) => ({ key: "authentication-results", value }));

  it("vouches for the sender only when the first one is Cloudflare's and DMARC passed for the From domain", () => {
    expect(cloudflareSaysDmarcPass(h("mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass"), "owner@example.com")).toBe(true);
    expect(cloudflareSaysDmarcPass(h("mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=pass (p=NONE) header.from=example.com"), "owner@example.com")).toBe(true);
    expect(cloudflareSaysDmarcPass(h("mx.cloudflare.net; dmarc=pass header.from=other.example"), "owner@example.com")).toBe(false);
    expect(cloudflareSaysDmarcPass(h("mx.cloudflare.net; spf=pass; dkim=pass; dmarc=fail"), "owner@example.com")).toBe(false);
    expect(cloudflareSaysDmarcPass(h("mx.cloudflare.net; spf=pass; dkim=pass"), "owner@example.com")).toBe(false);
    // A header the sender wrote, below Cloudflare's, never counts.
    expect(cloudflareSaysDmarcPass(h("mx.cloudflare.net; dmarc=fail", "mx.cloudflare.net; dmarc=pass"), "owner@example.com")).toBe(false);
    expect(cloudflareSaysDmarcPass(h("evil.example; dmarc=pass"), "owner@example.com")).toBe(false);
    expect(cloudflareSaysDmarcPass([], "owner@example.com")).toBe(false);
  });
});

// An Email Routing message as the Worker's email handler gets it.
function routed(raw: string, to = "cos@app.example", from = "owner@example.com") {
  const bytes = new TextEncoder().encode(raw);
  return {
    from,
    to,
    raw: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    }),
    rawSize: bytes.byteLength,
    headers: new Headers(),
    canBeForwarded: true,
    setReject: vi.fn(),
    forward: vi.fn(),
    reply: vi.fn(),
  } as unknown as ForwardableEmailMessage & { setReject: ReturnType<typeof vi.fn> };
}

const rfc822 = (over: { auth?: string; from?: string; subject?: string; body?: string } = {}) =>
  [
    `Authentication-Results: ${over.auth ?? "mx.cloudflare.net; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com"}`,
    `From: The Owner <${over.from ?? "owner@example.com"}>`,
    "To: cos@app.example",
    `Subject: ${over.subject ?? "test code 4821"}`,
    "Message-ID: <made-up-1@example.com>",
    "Date: Sun, 29 Nov 2026 10:05:00 +0000",
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    over.body ?? "Sent by hand for the M3 email wait.",
    "",
  ].join("\r\n");

// A run that waits for an email with a code (opening its record as the
// image's await_email does) and finishes with the code it is delivered.
const waitsForMail: Agent = async (body, run) => {
  if (body.start) {
    const opened = await openWaitIn(run, { callId: "adk-mail", name: "await_email", args: { kind: "code" } });
    if (opened.status !== 200) return { outcome: "failed", error: { kind: "agent_error", message: JSON.stringify(opened.body) } };
    return waiting("adk-mail", "await_email", { kind: "code" });
  }
  const response = (body.resume as { response: Record<string, string> }).response;
  return finishedWith(response.code ?? response.status ?? "");
};

const claimAddress = (address = "cos@app.example", userId = USER) =>
  env.DB.prepare("INSERT INTO app_mail_addresses (address, user_id, added_at) VALUES (?, ?, '2026-11-29T00:00:00.000Z')").bind(address, userId).run();

describe("mail through Cloudflare Email Routing", () => {
  it("wakes the parked run that waits for it, in a fresh container, and the run finishes with the code", async () => {
    await claimAddress();
    const { stub, begin } = await runWith(waitsForMail, { type: "proof_email", mail: { from: ["owner@example.com"], subject: "test code" } });
    await begin();
    await parked(stub);
    const [open] = await stub.waits();
    expect(open).toMatchObject({ name: "await_email", mail: { kind: "code", expects: { from: ["owner@example.com"], subject: "test code" } }, nextStep: "ask_owner" });

    // A mail from someone else, one with no code, and one Cloudflare did not
    // vouch for: each leaves the run parked.
    for (const raw of [rfc822({ from: "stranger@else.example", auth: "mx.cloudflare.net; dmarc=pass header.from=else.example" }), rfc822({ subject: "test code soon" }), rfc822({ auth: "mx.cloudflare.net; dmarc=fail" })]) {
      const message = routed(raw);
      await worker.email(message, env);
      expect(message.setReject).not.toHaveBeenCalled();
    }
    expect((await stub.record())!.state).toBe("parked");
    expect((await stub.waits())[0]!.state).toBe("open");

    await worker.email(routed(rfc822()), env);
    const { steps } = await finished(stub);
    expect(steps.map((s) => [s.kind, s.outcome, s.detail])).toEqual([
      ["start", "waiting", "await_email adk-mail"],
      ["resume", "finished", "4821"],
    ]);
    const [answered] = await stub.waits();
    expect(answered).toMatchObject({ state: "answered", closedBy: "mail", result: { status: "received", code: "4821", from: "owner@example.com" }, deliveredBy: "resume" });
    expect(answered!.result).not.toHaveProperty("subject");

    // The same mail again changes nothing.
    await worker.email(routed(rfc822()), env);
    expect(await stub.steps()).toHaveLength(2);
  });

  it("refuses mail to an address the app does not own, back to its sender", async () => {
    const message = routed(rfc822(), "nobody@app.example");
    await worker.email(message, env);
    expect(message.setReject).toHaveBeenCalledWith("This address takes no mail.");
  });

  it("drops, unstored, a mail too large to be a code, and one for a user whose runs wait for none", async () => {
    await claimAddress();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const big = routed(rfc822({ body: "x".repeat(MAX_ROUTED_BYTES + 1) }));
    await worker.email(big, env);
    await worker.email(routed(rfc822()), env);
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes("dropped") && l.includes("bytes, over"))).toBe(true);
    expect(lines.some((l) => l.includes("from example.com") && l.includes("dropped"))).toBe(true);
    // One line each, naming the sender's domain, never the subject.
    expect(lines.some((l) => l.includes("4821") || l.includes("test code"))).toBe(false);
    log.mockRestore();
  });

  it("does not wake a run that expects no mail: a run may wait for mail only from senders set when it starts", async () => {
    const { stub, begin } = await runWith(waitsForMail, { type: "proof_email" });
    await begin();
    const { steps } = await failed(stub);
    expect(steps[0]).toMatchObject({ outcome: "failed", detail: expect.stringContaining("this run expects no mail") });
  });
});

describe("a user's Chief, given a mail", () => {
  it("gives it to the oldest waiting run it matches, and only that one", async () => {
    await claimAddress();
    const first = await runWith(waitsForMail, { type: "proof_email", mail: { from: ["example.com"] } });
    await first.begin();
    await parked(first.stub);
    const second = await runWith(waitsForMail, { type: "proof_email", mail: { from: ["example.com"] } });
    await second.begin();
    await parked(second.stub);
    await worker.email(routed(rfc822()), env);
    await finished(first.stub);
    expect((await second.stub.record())!.state).toBe("parked");
    expect((await second.stub.waits())[0]!.state).toBe("open");
  });

  it("keeps a wait listed when its run fails to answer, and drops one whose record had already closed", async () => {
    const chief = env.CHIEF.getByName(USER);
    const sender = "owner@isolated.example";
    // The window is around the test clock's now, as the real run's own wait is.
    const clock = Date.now();
    const at = (offsetMs: number) => new Date(clock + offsetMs).toISOString();
    const listing = { userId: USER, callId: "adk-mail", name: "await_email" as const, mail: { kind: "code" as const, expects: { from: [sender] } }, openedAt: at(-5 * 60_000), timeoutAt: at(55 * 60_000) };
    // From a sender no other test's parked run expects, so only this test's listings match.
    const arrived = mail({ from: sender, receivedAt: at(0) });
    // A run whose object cannot answer: it holds no run, as an object reset mid-deploy may not.
    const unanswering = crypto.randomUUID();
    await chief.listWait({ ...listing, runId: unanswering });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await chief.handMail(USER, arrived)).toMatchObject({ woke: null });
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`mail for run ${unanswering} not taken`));
    expect((await chief.waitingList(USER)).filter((w) => w.runId === unanswering)).toHaveLength(1);
    await chief.unlistWait(USER, unanswering, "adk-mail");

    const { runId, stub, begin } = await runWith(waitsForMail, { type: "proof_email", mail: { from: [sender] } });
    await begin();
    await parked(stub);
    await stub.answer("adk-mail", { status: "received", code: "1111" }, "reply");
    await finished(stub);
    await chief.listWait({ ...listing, runId });
    expect(await chief.handMail(USER, arrived)).toMatchObject({ woke: null });
    expect((await chief.waitingList(USER)).filter((w) => w.runId === runId)).toEqual([]);
  });

  it("says why no run woke", async () => {
    const chief = env.CHIEF.getByName(USER);
    const { stub, begin } = await runWith(waitsForMail, { type: "proof_email", mail: { from: ["owner@example.com"] } });
    await begin();
    await parked(stub);
    const handed = await chief.handMail(USER, mail({ from: "stranger@else.example", receivedAt: new Date().toISOString() }));
    expect(handed).toEqual({ woke: null, why: "sender not expected (from else.example)" });
    const other = await addUser();
    expect(await env.CHIEF.getByName(other).handMail(other, mail())).toEqual({ woke: null, why: "this user has no runs" });
  });
});
