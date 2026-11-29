// Whether a mail is the one a waiting run expects (design-v3 2.6, 9.4; T22).
// The email wait does not care where mail comes from (the owner,
// 2026-11-28): any source hands the app a `Mail`, and the user's `Chief`
// gives it to the oldest of that user's waits that it matches
// (src/objects/chief.ts handMail). One source is built here, Cloudflare
// Email Routing to an address the app owns (src/mail/routed.ts), but not set
// up: no app address or Email Routing is configured in M3. T117 decides how
// real job mail arrives, and it hands mail to this same point; the live
// email check is M6 step 10, by T117's route.
//
//   readMailExpect(value) -> MailExpect          what a run may hear from, checked
//   matchMail(mail, wait) -> MailMatch           why it does not match, or what it delivers
//
// The fixed rules, decided in code (design-v3 9.4):
// - the source vouches for the sender (`senderVerified`: for Email Routing,
//   Cloudflare's own `dmarc=pass`), and the sender is one the run expects: an
//   exact address, or a domain and its subdomains;
// - it arrived inside the wait's window, from when it opened to its timeout;
// - its subject holds the run's expected words, when the run names any;
// - for a code, a run of 4 to 8 digits in the subject, else in the body; for
//   a link, the first https link whose host is an expected sender domain or
//   under one. Mail is data, never instructions: the run gets the code or
//   link, the verified sender and when it arrived, and never the subject or
//   the body, which the sender wrote and the model would read.

export interface Mail {
  // The sender's address, as the message's From header gives it.
  from: string;
  // The app's address it reached.
  to: string;
  subject: string;
  // The plain-text body, or the HTML body's text.
  text: string;
  // ISO 8601 UTC, when the app received it.
  receivedAt: string;
  // The source's own word that the sender is who the From header says.
  senderVerified: boolean;
}

// What a run may hear from, set by the shell when the run starts (never by
// the model): the senders, each an address (`codes@example.com`) or a domain
// (`example.com`, which takes its subdomains too), and words its subject
// must hold, if any.
export interface MailExpect {
  from: string[];
  subject?: string;
}

// What `await_email` waits for: a code, a link, or the mail itself (a
// confirmation).
export const MAIL_KINDS = ["code", "link", "mail"] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

export interface MailWait {
  kind: MailKind;
  expects: MailExpect;
  openedAt: string;
  timeoutAt: string;
}

export type MailMatch =
  | { matched: false; why: "sender not verified" | "sender not expected" | "outside the window" | "subject not expected" | "no code" | "no link" }
  | { matched: true; result: Record<string, string> };

const ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const MAX_SENDERS = 10;
const MAX_SUBJECT = 200;

const lower = (s: string) => s.trim().toLowerCase();

// A run's expectation as given (a form, a stored row), checked and made
// lowercase; refused with the reason when it is not one.
export function readMailExpect(value: unknown): MailExpect {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("the mail a run expects is an object");
  const { from, subject } = value as Record<string, unknown>;
  if (!Array.isArray(from) || from.length === 0 || from.length > MAX_SENDERS) throw new Error(`a run expects mail from 1 to ${MAX_SENDERS} senders`);
  const senders = from.map((s) => (typeof s === "string" ? lower(s) : ""));
  const bad = senders.find((s) => !ADDRESS.test(s) && !DOMAIN.test(s));
  if (bad !== undefined) throw new Error(`"${bad}" is not an email address or a domain`);
  if (subject !== undefined && (typeof subject !== "string" || subject.length > MAX_SUBJECT)) throw new Error(`the subject words are text of at most ${MAX_SUBJECT} characters`);
  const words = typeof subject === "string" ? subject.trim() : "";
  return { from: [...new Set(senders)], ...(words ? { subject: words } : {}) };
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);
const underDomain = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

export const senderExpected = (from: string, expects: MailExpect): boolean => {
  const sender = lower(from);
  return expects.from.some((s) => (s.includes("@") ? s === sender : underDomain(domainOf(sender), s)));
};

const CODE = /(?<![\d-])\d{4,8}(?![\d-])/;
const LINK = /https:\/\/[^\s<>"')\]]+/g;

const firstCode = (mail: Mail): string | undefined => CODE.exec(mail.subject)?.[0] ?? CODE.exec(mail.text)?.[0];

function firstLink(mail: Mail, expects: MailExpect): string | undefined {
  const domains = expects.from.map((s) => (s.includes("@") ? domainOf(s) : s));
  for (const raw of mail.text.match(LINK) ?? []) {
    const link = raw.replace(/[.,;:!?]+$/, "");
    let host: string;
    try {
      host = new URL(link).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (domains.some((d) => underDomain(host, d))) return link;
  }
  return undefined;
}

export function matchMail(mail: Mail, wait: MailWait): MailMatch {
  if (!mail.senderVerified) return { matched: false, why: "sender not verified" };
  if (!senderExpected(mail.from, wait.expects)) return { matched: false, why: "sender not expected" };
  const at = Date.parse(mail.receivedAt);
  if (!(at >= Date.parse(wait.openedAt) && at <= Date.parse(wait.timeoutAt))) return { matched: false, why: "outside the window" };
  if (wait.expects.subject && !mail.subject.toLowerCase().includes(wait.expects.subject.toLowerCase())) return { matched: false, why: "subject not expected" };
  const said = { status: "received", from: lower(mail.from), received_at: mail.receivedAt };
  if (wait.kind === "code") {
    const code = firstCode(mail);
    return code ? { matched: true, result: { ...said, code } } : { matched: false, why: "no code" };
  }
  if (wait.kind === "link") {
    const link = firstLink(mail, wait.expects);
    return link ? { matched: true, result: { ...said, link } } : { matched: false, why: "no link" };
  }
  return { matched: true, result: said };
}
