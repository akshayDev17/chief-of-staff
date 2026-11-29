// Mail that reaches the app through Cloudflare Email Routing: one mail
// source, built here (T22) and not set up; no app address or Email Routing
// is configured in M3, and the live email check is M6 step 10, by the route
// T117 chooses. A message sent to an address the app owns (migration 0020)
// is handed to the Worker's email handler (src/index.ts), which gives it to
// the address's user's `Chief` as a `Mail` (src/mail/match.ts); any waiting
// run of that user that expects it wakes with it. The waiting logic is the
// same whatever the source (the owner, 2026-11-28); real job mail arrives
// another way, decided in T117.
//
//   takeRoutedMail(message, env, now?) -> RoutedOutcome
//
// What it trusts. Email Routing "validates Domain-based Message
// Authentication, Reporting & Conformance (DMARC) before invoking your
// Worker. It prepends a standard `Authentication-Results` header that
// records SPF, DKIM, and DMARC results", and "Other `Authentication-Results`
// headers may have been supplied by the sender and should not be trusted"
// (developers.cloudflare.com/email-routing/email-workers/runtime-api/). So
// the sender counts as verified only when the message's first such header is
// Cloudflare's own (`mx.cloudflare.net`) and says `dmarc=pass`, for the From
// header's own domain when it names one. The time is the app's, never the
// message's Date header.
//
// What it keeps. Nothing: a message for an address the app does not own is
// refused back to the sender; one that wakes no run is dropped unstored. One
// log line each, with the sender's domain and never the subject or body
// (design-v3 9.4).

import PostalMime from "postal-mime";
import type { Chief, MailHanded } from "../objects/chief";
import type { Mail } from "./match";

export interface RoutedEnv {
  DB: D1Database;
  CHIEF: DurableObjectNamespace<Chief>;
}

export type RoutedOutcome = { kind: "refused"; why: string } | { kind: "dropped"; why: string } | { kind: "woke"; runId: string };

// A code or a link comes in a small mail; anything much larger is not one.
export const MAX_ROUTED_BYTES = 2 * 1024 * 1024;

const CLOUDFLARE_AUTHSERV = "mx.cloudflare.net";

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

// Whether the first Authentication-Results header is Cloudflare's own and
// says the From domain passed DMARC.
export function cloudflareSaysDmarcPass(headers: ReadonlyArray<{ key: string; value: string }>, from: string): boolean {
  const first = headers.find((h) => h.key === "authentication-results");
  if (!first) return false;
  const [authserv, ...clauses] = first.value.split(";").map((c) => c.trim());
  if (authserv?.toLowerCase() !== CLOUDFLARE_AUTHSERV) return false;
  const dmarc = clauses.find((c) => /^dmarc\s*=/i.test(c));
  if (!dmarc || !/^dmarc\s*=\s*pass\b/i.test(dmarc)) return false;
  const headerFrom = /\bheader\.from\s*=\s*([^\s;]+)/i.exec(dmarc)?.[1]?.toLowerCase();
  return headerFrom === undefined || headerFrom === domainOf(from);
}

// An HTML body's text, keeping each link's address, for a mail with no text part.
const htmlText = (html: string): string =>
  html
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi, " $1 ")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const log = (userId: string, from: string, at: Date, outcome: string) => console.log(`mail to an app address of user ${userId}: from ${domainOf(from) || "unknown"} at ${at.toISOString()}: ${outcome}`);

export async function takeRoutedMail(message: ForwardableEmailMessage, env: RoutedEnv, now: Date = new Date()): Promise<RoutedOutcome> {
  const to = message.to.trim().toLowerCase();
  const owner = await env.DB.prepare("SELECT user_id FROM app_mail_addresses WHERE address = ?").bind(to).first<{ user_id: string }>();
  if (!owner) {
    message.setReject("This address takes no mail.");
    console.log(`mail to ${to}, an address the app does not own, from ${domainOf(message.from)} at ${now.toISOString()}: refused`);
    return { kind: "refused", why: "not an address the app owns" };
  }
  if (message.rawSize > MAX_ROUTED_BYTES) {
    log(owner.user_id, message.from, now, `dropped: ${message.rawSize} bytes, over ${MAX_ROUTED_BYTES}`);
    return { kind: "dropped", why: "too large" };
  }
  let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    parsed = await PostalMime.parse(message.raw);
  } catch (error) {
    log(owner.user_id, message.from, now, `dropped: unreadable (${error instanceof Error ? error.message : String(error)})`);
    return { kind: "dropped", why: "unreadable" };
  }
  const from = (parsed.from && parsed.from.address ? parsed.from.address : message.from).trim().toLowerCase();
  const mail: Mail = {
    from,
    to,
    subject: parsed.subject ?? "",
    text: parsed.text ?? (parsed.html ? htmlText(parsed.html) : ""),
    receivedAt: now.toISOString(),
    senderVerified: cloudflareSaysDmarcPass(parsed.headers, from),
  };
  const handed: MailHanded = await env.CHIEF.getByName(owner.user_id).handMail(owner.user_id, mail, now);
  if (handed.woke) {
    log(owner.user_id, from, now, `woke run ${handed.woke.runId}`);
    return { kind: "woke", runId: handed.woke.runId };
  }
  log(owner.user_id, from, now, `dropped: ${handed.why}`);
  return { kind: "dropped", why: handed.why };
}
