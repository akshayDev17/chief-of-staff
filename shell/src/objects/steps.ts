// A step's life in its container, from seam version 2 (src/agent/seam.ts;
// T27), and the routes its container reaches the run's `Run` object by on
// sessions.cos.
//
// Why. Every step runs from the `Run` object's alarm, and an alarm call has
// 15 minutes of wall time ("Alarm handler invocations have a maximum wall time
// of 15 minutes", durable-objects/platform/limits/). A browser step can last
// longer: the first sign-in alone holds its container for the hold time (L17).
// So the alarm only starts the step: it starts the container, sends the step,
// and returns once the image has accepted it. The step then runs in the
// container, and the container's own requests keep it alive:
//
// - The hold. While its step runs, the image keeps one request open here,
//   held for up to POLL_HOLD_MAX_SECONDS and then sent again. A Durable
//   Object that is handling a request is not idle, so Cloudflare keeps its
//   container running ("If the Durable Object handles another request before
//   the timeout ends, the same container is still running",
//   durable-objects/api/container/), and incoming requests have no wall-time
//   limit while the caller stays connected. Each answer says whether the step
//   is still open. When it is not (its run ended, or it ran past its longest
//   time), the image stops it.
// - The reply. When the step ends, the image sends its reply here, in the
//   step's own seam version's shape. The `Run` object records it as it
//   recorded seam 1's answer to /v1/run, and its alarm stops the container.
//
// An open step past LONGEST_STEP_SECONDS, or whose container has stopped, is
// a lost step (run.ts recoverLostStep), the same as a seam 1 step whose
// object ended during it.
//
// The user's own locale and time zone (T27): the browser starts with them,
// taken once from the user's own browser the first time the user opens the
// remote view, and kept for every sitting (chief.ts). Until they are known,
// the image's request for them is held while the step is younger than the hold
// time (L17), so a first sitting waits while the user opens the remote view.
//
// sessions.cos, beside the session and wait routes (sessions.ts, waits.ts):
//   GET  /v1/steps/<step>/hold?waitSeconds=<n>    -> 200 {open} | 404
//   POST /v1/steps/<step>/reply  <reply>          -> 200 {recorded} | 400 | 404 | 409
//   GET  /v1/browser/settings?waitSeconds=<n>     -> 200 {settings: {locale, timeZone} | null, holding}
// Every refusal is {error: <reason>} with a 4xx.

import { HOLD_SECONDS, POLL_HOLD_MAX_SECONDS, Refusal } from "./waits";

// The longest a step may run in its container before it counts as lost: T27's
// starting value, for the owner to change. The browser check's two holds
// (the remote view, then Done) take up to 2 × L17; a LinkedIn sitting
// (design-v3's illustration: 20 minutes) and its sign-in fit inside it too.
export const LONGEST_STEP_SECONDS = 60 * 60;

// How long a first sitting waits for the user to open the remote view.
export const SETTINGS_HOLD_SECONDS = HOLD_SECONDS;

export interface BrowserSettings {
  // A BCP 47 tag, e.g. en-IN, and an IANA time zone, e.g. Asia/Kolkata.
  locale: string;
  timeZone: string;
}

const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,4}$/;

// A locale and time zone a browser reported, checked before they are kept:
// a well-formed language tag, and a time zone this runtime knows.
export function readBrowserSettings(locale: unknown, timeZone: unknown): BrowserSettings | undefined {
  if (typeof locale !== "string" || typeof timeZone !== "string" || !LOCALE.test(locale) || timeZone.length > 64) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    return undefined;
  }
  return { locale, timeZone };
}

export interface StepHandlers {
  hold(step: number, waitSeconds: number): Promise<{ open: boolean }>;
  reply(step: number, body: unknown): Promise<{ recorded: boolean }>;
  settings(waitSeconds: number): Promise<{ settings: BrowserSettings | null; holding: boolean }>;
}

const STEP = /^\/v1\/steps\/(\d{1,9})\/(hold|reply)$/;
const SETTINGS = "/v1/browser/settings";

export const isStepPath = (pathname: string): boolean => STEP.test(pathname) || pathname === SETTINGS;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

const waitSeconds = (url: URL): number => {
  const n = Number(url.searchParams.get("waitSeconds") ?? 0);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), POLL_HOLD_MAX_SECONDS) : 0;
};

export async function handleStepRequest(request: Request, handlers: StepHandlers): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (url.pathname === SETTINGS) {
      if (request.method !== "GET") return json({ error: "use GET" }, 405);
      return json(await handlers.settings(waitSeconds(url)));
    }
    const [, seq, what] = STEP.exec(url.pathname)!;
    const step = Number(seq);
    if (what === "hold") {
      if (request.method !== "GET") return json({ error: "use GET" }, 405);
      return json(await handlers.hold(step, waitSeconds(url)));
    }
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: "a step's reply is JSON" }, 400);
    }
    return json(await handlers.reply(step, body));
  } catch (error) {
    if (error instanceof Refusal) return json({ error: error.message }, error.status);
    throw error;
  }
}
