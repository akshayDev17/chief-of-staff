// When NodeMaven can be used (AKS-32 "When NodeMaven cannot be used"):
// until the Admin · NodeMaven card is filled (connected, a state chosen),
// and while NodeMaven is disconnected or its traffic has run out, no
// LinkedIn or portal browser starts for anyone, and one already running
// stops before its next page load. There is no fallback to Cloudflare's own
// addresses. The condition is read from NodeMaven at the moment it is needed
// (a browser about to start, a page about to load, the card opening), never
// on a timer, and the app never changes the owner's choices to get past it:
// it stops and says why.
//
//   readGate(deps) -> { link?, account?, stop? }       the condition, read now
//   openSession(deps, userId, ttlSeconds) -> { session } | { stop }
//   stopText(stop) -> string                           what the owner reads
//
// openSession is what a sitting or an application calls as its browser is
// about to start (T27, T29): it reads the condition, makes the user's own
// sub-user on the connected account when they have none (AKS-32: "at the
// start of their next sitting or application, with the same call used for a
// new user"), and builds a new session's username (session.ts). The session's
// password is the sub-user's: the caller hands it to that browser alone and
// never shows, logs or stores it. A user's starts go through their own Chief,
// one at a time (src/objects/chief.ts), so one user's sub-user is never made
// twice at once.

import { AppNotConfigured } from "../app-config";
import { createSubUser, readAccountStatus, SUB_USER_PREFIX, type AccountStatus, type NodeMavenRefusal } from "./api";
import { ALNUM, GATEWAY_HOST, GATEWAY_HTTP_PORT, LOWER_ALNUM, newSessionId, randomText, sessionUsername, ttlText } from "./session";
import { readLink, readSubUser, saveSubUser, type Link, type OwnerVault, type SubUser } from "./store";
import type { IndianState } from "./api";

export type Stop =
  | { kind: "app_not_configured" } // the vault key is not set (README "Releasing the shell")
  | { kind: "not_connected" } // the card has no NodeMaven account
  | { kind: "no_state" } // connected, no state chosen yet
  | { kind: "key_refused" } // NodeMaven refused the app's own key (revoked, or the account gone)
  | { kind: "traffic_out" } // the account's traffic has run out
  | { kind: "account_off"; reason: string } // the account cannot send traffic for another reason
  | { kind: "sub_users_off" } // NodeMaven has sub-users switched off for the account
  | { kind: "no_answer"; detail: string }; // NodeMaven did not answer, or answered with an error

export function stopText(stop: Stop): string {
  switch (stop.kind) {
    case "app_not_configured":
      return "The app's vault key is not set, so NodeMaven's details cannot be read.";
    case "not_connected":
      return "NodeMaven is not connected, so no LinkedIn or portal browser can start.";
    case "no_state":
      return "Choose the state sessions go to. No LinkedIn or portal browser starts until then.";
    case "key_refused":
      return "NodeMaven refused the app's key. Connect NodeMaven again.";
    case "traffic_out":
      return "NodeMaven traffic ran out: top up.";
    case "account_off":
      return `NodeMaven says the account cannot send traffic: ${stop.reason}`;
    case "sub_users_off":
      return "NodeMaven has sub-users switched off for this account, so no browser starts. Ask NodeMaven to switch them on.";
    case "no_answer":
      return `NodeMaven could not be read just now: ${stop.detail}`;
  }
}

export interface GateDeps {
  db: D1Database;
  vault: OwnerVault;
  fetcher?: typeof fetch;
}

export interface Gate {
  link?: Link;
  account?: AccountStatus;
  stop?: Stop;
}

// A refusal of a call made with the app's own key: 401 or 403 means the key
// itself (documented as 403 for GET /users/me; 401 is HTTP's own).
const keyStop = (r: NodeMavenRefusal): Stop => (r.status === 401 || r.status === 403 ? { kind: "key_refused" } : { kind: "no_answer", detail: r.message });

export async function readGate(deps: GateDeps): Promise<Gate> {
  let link: Link | undefined;
  try {
    link = await readLink(deps.db, deps.vault);
  } catch (e) {
    if (e instanceof AppNotConfigured) return { stop: { kind: "app_not_configured" } };
    throw e;
  }
  if (!link) return { stop: { kind: "not_connected" } };
  if (!link.state) return { link, stop: { kind: "no_state" } };
  const read = await readAccountStatus(link.appKey.secret, deps.fetcher);
  if (!read.ok) return { link, stop: keyStop(read.refusal) };
  const account = read.value;
  if (account.reasonCode === "traffic_limit_reached" || account.trafficLeftBytes <= 0) return { link, account, stop: { kind: "traffic_out" } };
  if (!account.trafficAllowed) return { link, account, stop: { kind: "account_off", reason: account.reason || account.reasonCode || "no reason given" } };
  return { link, account };
}

// One session's way out through NodeMaven, for one browser. `password` is a
// secret: it goes to that browser and nowhere else.
export interface Session {
  host: string;
  port: number;
  username: string;
  password: string;
  sid: string;
  state: IndianState;
  expiresAt: string;
}

// A new sub-user's name and password: 9 to 100 letters, digits or
// underscores (POST /sub-users/). The name is the deployment's own prefix
// (api.ts SUB_USER_PREFIX: "cos_", or the sandbox's "cos_sbx_") and then
// random, not the user's id or address, so it says nothing about the user,
// a second account the owner connects later can never already hold it, and
// the owner can tell the real app's sub-users from the sandbox's.
const newSubUserCredentials = () => ({ username: `${SUB_USER_PREFIX}${randomText(LOWER_ALNUM, 24)}`, password: randomText(ALNUM, 40) });

async function ensureSubUser(deps: GateDeps, link: Link, userId: string, now: Date): Promise<{ sub: SubUser } | { stop: Stop }> {
  const existing = await readSubUser(deps.db, deps.vault, link, userId);
  if (existing) return { sub: existing };
  const credentials = newSubUserCredentials();
  const made = await createSubUser(link.appKey.secret, credentials, deps.fetcher);
  if (!made.ok) return { stop: made.refusal.code === "sub_users_off" ? { kind: "sub_users_off" } : keyStop(made.refusal) };
  const sub = { id: made.value.id, ...credentials };
  await saveSubUser(deps.db, deps.vault, link, userId, sub, now);
  return { sub };
}

export async function openSession(deps: GateDeps, userId: string, ttlSeconds: number, now: Date): Promise<{ session: Session } | { stop: Stop }> {
  // A length NodeMaven would refuse fails here, before anything is made.
  ttlText(ttlSeconds);
  const gate = await readGate(deps);
  if (gate.stop) return { stop: gate.stop };
  const link = gate.link!;
  const state = link.state!;
  const got = await ensureSubUser(deps, link, userId, now);
  if ("stop" in got) return got;
  const sid = newSessionId();
  return {
    session: {
      host: GATEWAY_HOST,
      port: GATEWAY_HTTP_PORT,
      username: sessionUsername({ subUser: got.sub.username, state: state.code, sid, ttlSeconds }),
      password: got.sub.password,
      sid,
      state,
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    },
  };
}
