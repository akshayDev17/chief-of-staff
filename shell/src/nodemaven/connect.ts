// The Admin · NodeMaven card's three changes (AKS-32), each made only when
// the owner asks for it on the card, each answering what it did or the one
// plain problem that stopped it:
//
//   connectNodeMaven(deps, ownerUserId, ownerKey, now)   the owner's key, used once to mint the app's own
//   chooseState(deps, code, now)                         the state every session goes to
//   disconnectNodeMaven(deps)                            revoke the app's key at NodeMaven, then forget it
//   revokeEveryExtraKey(deps, ownerKey?)                 revoke every sub-key on the account, the app's too, then forget it
//
// Connect takes the owner's NodeMaven API key and uses it for exactly one
// call, minting the app's own key (POST /api-keys, named the deployment's
// own api.ts APP_KEY_NAME: "chief-of-staff", the sandbox's "chief-of-staff-sandbox");
// the owner's key is then dropped: never stored, logged, echoed back or put
// in a problem. Only the app's key goes into the owner's vault, and the state
// once chosen (store.ts). Connecting while connected is refused: the card's
// "Connect a different NodeMaven account" disconnects first.

import { AppNotConfigured } from "../app-config";
import { mintAppKey, readAccountStatus, readIndianStates, revokeAppKey, revokeEveryKey, type IndianState } from "./api";
import { checkVaultOpens, clearLink, readConnectionOwner, readLink, saveAppKey, saveState, type OwnerVault } from "./store";

export interface ConnectDeps {
  db: D1Database;
  vault: OwnerVault;
  fetcher?: typeof fetch;
}

// `alreadyGone`: Disconnect found the key unknown to NodeMaven, so there was
// nothing left to revoke. `revoked`: how many keys "Revoke every extra key"
// revoked, when NodeMaven said. `openNodeMaven`: the problem is one the owner
// settles in NodeMaven's dashboard. `askOwnerKey`: NodeMaven refused the
// app's key for it, so the card asks for the owner's main key.
export type Outcome = { ok: true; state?: IndianState; alreadyGone?: boolean; revoked?: number } | { problem: string; details?: string; openNodeMaven?: true; askOwnerKey?: true };

export const NOT_CONFIGURED = "The app's vault key is not set, so nothing can be kept in your vault yet.";
const COPY_AGAIN = "Copy it again from Profile, then API key, in NodeMaven's dashboard.";

// Turns the vault key missing into the card's one plain problem.
async function inVault<T extends Outcome>(work: () => Promise<T>): Promise<T | { problem: string }> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof AppNotConfigured) return { problem: NOT_CONFIGURED };
    throw e;
  }
}

// What is wrong with a pasted main key before it goes to NodeMaven, if anything.
function ownerKeyProblem(key: string): string | undefined {
  if (!key) return `Paste your NodeMaven API key. ${COPY_AGAIN}`;
  if (key.length > 500 || /\s/.test(key)) return `That isn't a NodeMaven API key. ${COPY_AGAIN}`;
  return undefined;
}

export function connectNodeMaven(deps: ConnectDeps, ownerUserId: string, ownerKey: string, now: Date): Promise<Outcome> {
  return inVault(async (): Promise<Outcome> => {
    if (await readLink(deps.db, deps.vault)) return { problem: "NodeMaven is already connected. Disconnect it first." };
    const key = ownerKey.trim();
    const pasteProblem = ownerKeyProblem(key);
    if (pasteProblem) return { problem: pasteProblem };
    // The vault must open before a key is minted, or the key would be left
    // valid at NodeMaven with nowhere to keep it (AppNotConfigured here).
    await checkVaultOpens(deps.vault, ownerUserId);
    const minted = await mintAppKey(key, deps.fetcher);
    if (!minted.ok) {
      const r = minted.refusal;
      if (r.status === 401 || r.status === 403) return { problem: `NodeMaven didn't accept that API key. ${COPY_AGAIN}`, details: r.message };
      if (r.status === 409) return { problem: "Your NodeMaven account has reached its limit of API keys. Revoke one you don't use in NodeMaven's dashboard, then connect again.", details: r.message };
      if (r.status === 0) return { problem: "NodeMaven didn't answer. Try again." };
      return { problem: "NodeMaven didn't make the app's key. Try again.", details: r.status ? `${r.status}: ${r.message}` : r.message };
    }
    try {
      await saveAppKey(deps.db, deps.vault, ownerUserId, minted.value, now);
    } catch (e) {
      // Kept nowhere, so it must not stay valid at NodeMaven.
      await revokeAppKey(minted.value.secret, minted.value.id, deps.fetcher);
      throw e;
    }
    return { ok: true };
  });
}

// The state must be one NodeMaven lists now (read again with the app's key),
// so a session username only ever carries NodeMaven's own value for it.
export function chooseState(deps: ConnectDeps, code: string, now: Date): Promise<Outcome> {
  return inVault(async (): Promise<Outcome> => {
    const link = await readLink(deps.db, deps.vault);
    if (!link) return { problem: "Connect NodeMaven first." };
    if (!code) return { problem: "Choose a state from the list." };
    const states = await readIndianStates(link.appKey.secret, deps.fetcher);
    if (!states.ok) return { problem: "NodeMaven's list of states couldn't be read. Try again.", details: states.refusal.message };
    const state = states.value.find((s) => s.code === code);
    if (!state) return { problem: "NodeMaven doesn't list that state now. Choose one from the list." };
    await saveState(deps.vault, link, state, now);
    return { ok: true, state };
  });
}

// One read with the key itself: refused again (401, 403) means NodeMaven no
// longer accepts it.
async function keyRefused(appKey: string, fetcher?: typeof fetch): Promise<boolean> {
  return (await probeAnswer(appKey, fetcher)) === "refused";
}

async function probeAnswer(appKey: string, fetcher?: typeof fetch): Promise<"accepted" | "refused" | "unclear"> {
  const probe = await readAccountStatus(appKey, fetcher);
  if (probe.ok) return "accepted";
  return probe.refusal.status === 401 || probe.refusal.status === 403 ? "refused" : "unclear";
}

// Revokes the app's key at NodeMaven first; only then is it forgotten. A key
// NodeMaven answers 401 or 404 for is already gone there, so it is forgotten
// too. A 403 may mean the key is dead or that it may not revoke itself, so the
// key is probed once (GET /account/): refused again (401, 403) it is dead and
// forgotten; answered, it is live and the connection stays. Any other failure
// keeps the connection as it is, with the problem, so the key is never left
// valid at NodeMaven while the card says Disconnected.
export function disconnectNodeMaven(deps: ConnectDeps): Promise<Outcome> {
  return inVault(async (): Promise<Outcome> => {
    const owner = await readConnectionOwner(deps.db);
    if (!owner) return { ok: true };
    const link = await readLink(deps.db, deps.vault);
    let alreadyGone = !link;
    if (link) {
      const revoked = await revokeAppKey(link.appKey.secret, link.appKey.id, deps.fetcher);
      if (!revoked.ok) {
        const { status, message } = revoked.refusal;
        const deadKey = status === 403 && (await keyRefused(link.appKey.secret, deps.fetcher));
        alreadyGone = status === 401 || status === 404 || deadKey;
        if (!alreadyGone) {
          const details = status ? { details: `${status}: ${message}` } : {};
          if (status === 403) return { problem: "NodeMaven refused to revoke the app's key, so it is still connected.", ...details };
          return { problem: status === 0 ? "NodeMaven didn't answer, so the app's key is still connected. Try again." : "NodeMaven didn't revoke the app's key, so it is still connected. Try again.", ...details };
        }
      }
    }
    await clearLink(deps.db, deps.vault, { ownerUserId: owner });
    return { ok: true, ...(alreadyGone ? { alreadyGone: true } : {}) };
  });
}

// The emergency (AKS-182): every sub-key on the account stops at once, the
// app's own included (POST /api-keys/revoke-all), so the app then forgets its
// key, its state and every sub-user record, as Disconnect does. Sent with the
// app's key; when NodeMaven refuses that key (401, 403), the card asks for the
// owner's main key, which is used for that one call and dropped: never
// stored, logged, echoed back or put in a problem. Afterwards the app's key is
// read once (GET /account/): the app forgets it only when that read is refused
// (401, 403). If NodeMaven still accepts it (a main key from another account,
// say) or the read gets no clear answer (no reply, 5xx, 429, an unreadable
// body), the connection stays and the card says so, so the key is never left
// valid while the card says not connected.
export function revokeEveryExtraKey(deps: ConnectDeps, ownerKey?: string): Promise<Outcome> {
  return inVault(async (): Promise<Outcome> => {
    const link = await readLink(deps.db, deps.vault);
    if (!link) return { problem: "Connect NodeMaven first." };
    const withOwnerKey = ownerKey !== undefined;
    const key = withOwnerKey ? ownerKey.trim() : link.appKey.secret;
    const pasteProblem = withOwnerKey ? ownerKeyProblem(key) : undefined;
    if (pasteProblem) return { problem: pasteProblem, askOwnerKey: true };
    const answer = await revokeEveryKey(key, deps.fetcher);
    if (!answer.ok) {
      const { status, message } = answer.refusal;
      const details = status ? { details: `${status}: ${message}` } : {};
      if (status === 401 || status === 403) {
        return withOwnerKey
          ? { problem: `NodeMaven didn't accept that API key, so no key was revoked. ${COPY_AGAIN}`, ...details, askOwnerKey: true }
          : { problem: "NodeMaven refused the app's key for this, so no key was revoked. Paste your main API key to revoke them with it.", ...details, askOwnerKey: true };
      }
      const again = withOwnerKey ? { askOwnerKey: true as const } : {};
      return { problem: status === 0 ? "NodeMaven didn't answer. Try again." : "NodeMaven didn't revoke the keys. Try again.", ...details, ...again };
    }
    const afterwards = await probeAnswer(link.appKey.secret, deps.fetcher);
    if (afterwards === "unclear") {
      return {
        problem: "NodeMaven didn't confirm the app's key is revoked, so the app stays connected. Try again.",
        ...(withOwnerKey ? { askOwnerKey: true as const } : {}),
      };
    }
    if (afterwards === "accepted") {
      return withOwnerKey
        ? { problem: "NodeMaven revoked the extra keys of the key you pasted but still accepts the app's key, so the app stays connected. Paste this account's main key.", askOwnerKey: true }
        : { problem: "NodeMaven said it revoked every extra key but still accepts the app's key, so the app stays connected. Try again." };
    }
    await clearLink(deps.db, deps.vault, link);
    return { ok: true, ...(answer.value !== undefined ? { revoked: answer.value } : {}) };
  });
}
