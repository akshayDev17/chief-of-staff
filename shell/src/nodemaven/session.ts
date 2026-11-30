// A NodeMaven session's username (AKS-32 "The session username"): built for
// every LinkedIn sitting and portal application from the user's own
// sub-user, in NodeMaven's documented order
// (https://docs.nodemaven.com/residential-mobile/proxy-string, read
// 2026-11-30: "USERNAME -country- -region- -city- or -zip- -isp-
// -type-mobile -ipv4-true -sid- -ttl- -filter- or -speed- -norotate-true"):
//
//   <sub-user>-country-in-region-<state>-sid-<13 characters>-ttl-<length>-filter-medium-norotate-true
//
// No city, so NodeMaven picks one at random in the state. The state is
// NodeMaven's own value for it (GET /locations/regions/ `code`), with an
// underscore for any space ("Any location value containing a space uses an
// underscore in its place"). A new session id gives a new address; the
// length is at most 24 hours (Custom TTL "accepts 60 to 86,400 seconds"),
// written in lowercase units (`24h`, `8m20s`). `-filter-medium` is
// NodeMaven's default Quality filter, written out. `-norotate-true` keeps
// the one address for the whole session: "If that IP temporarily goes
// offline, the session waits for it to come back", with no documented time
// limit, so the browser that uses the session (T27, T29) waits at most its
// own minute before it ends that sitting cleanly.
//
//   newSessionId() -> string                    13 characters, [a-z0-9]
//   ttlText(seconds) -> string                  "24h", "8m20s"
//   sessionUsername(parts) -> string            throws on a part NodeMaven would not read

// NodeMaven's gateway and its first HTTP port (HTTP 8080 to 9080 and 32000
// to 33000; SOCKS5 1080 to 2080 and 42000 to 43000; "any port in range",
// https://docs.nodemaven.com/residential-mobile/protocols-and-ports).
export const GATEWAY_HOST = "gate.nodemaven.com";
export const GATEWAY_HTTP_PORT = 8080;

export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 86_400;
// The dashboard's session ids are 13 characters ("Session IDs are generated
// for you as a 13-character string"); they "cannot contain `-` or
// whitespace".
export const SESSION_ID_LENGTH = 13;

export const LOWER_ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
export const ALNUM = `${LOWER_ALNUM}ABCDEFGHIJKLMNOPQRSTUVWXYZ`;

// `length` characters from `alphabet`, each equally likely: a random byte at
// or above the largest multiple of the alphabet's size under 256 is dropped.
export function randomText(alphabet: string, length: number): string {
  const limit = 256 - (256 % alphabet.length);
  let text = "";
  while (text.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && text.length < length) text += alphabet[b % alphabet.length];
    }
  }
  return text;
}

export const newSessionId = (): string => randomText(LOWER_ALNUM, SESSION_ID_LENGTH);

export function ttlText(seconds: number): string {
  if (!Number.isInteger(seconds) || seconds < MIN_TTL_SECONDS || seconds > MAX_TTL_SECONDS) {
    throw new Error(`a NodeMaven session lasts ${MIN_TTL_SECONDS} to ${MAX_TTL_SECONDS} whole seconds, not ${seconds}`);
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h ? `${h}h` : ""}${m ? `${m}m` : ""}${s ? `${s}s` : ""}`;
}

// A sub-user's name: 9 to 100 letters, digits or underscores (POST
// /sub-users/ `proxy_username`, pattern ^[a-zA-Z0-9_]*$).
const SUB_USER = /^[A-Za-z0-9_]{9,100}$/;
// A state value as it goes in the username: no hyphen, which would end it.
const STATE = /^[A-Za-z0-9_]+$/;
const SESSION_ID = /^[A-Za-z0-9]+$/;

export interface SessionParts {
  subUser: string;
  // NodeMaven's own value for the state (`code` from the regions list).
  state: string;
  sid: string;
  ttlSeconds: number;
}

export function sessionUsername(parts: SessionParts): string {
  if (!SUB_USER.test(parts.subUser)) throw new Error("a sub-user's name is 9 to 100 letters, digits or underscores");
  const state = parts.state.trim().replace(/\s+/g, "_");
  if (!STATE.test(state)) throw new Error("a state's value is letters, digits and underscores");
  if (!SESSION_ID.test(parts.sid)) throw new Error("a session id is letters and digits");
  return `${parts.subUser}-country-in-region-${state}-sid-${parts.sid}-ttl-${ttlText(parts.ttlSeconds)}-filter-medium-norotate-true`;
}
