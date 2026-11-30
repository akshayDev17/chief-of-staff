// What the app keeps of the owner's NodeMaven connection (AKS-32): in the
// owner's vault (src/vault.ts) the app's own key and the chosen state, and
// each user's sub-user's username and password; in D1 only whose vault that
// is (nodemaven_connection) and which users have a sub-user
// (nodemaven_sub_users, migration 0024). The owner's own NodeMaven key is
// never kept: Connect uses it once to mint the app's key and drops it. No
// main proxy username or password is ever asked for or kept. Nothing here is
// shown, logged or sent to the browser.
//
//   readLink(db, vault) -> Link | undefined
//   saveAppKey(db, vault, ownerUserId, appKey, now)       a new connection: the old one's records go
//   saveState(vault, link, state, now)
//   clearLink(db, vault, link)                            the connection and every sub-user record
//   readConnectionOwner(db) -> user id | undefined
//   readSubUser(db, vault, link, userId) -> SubUser | undefined
//   saveSubUser(db, vault, link, userId, subUser, now)
//   readSubUserIds(db) -> user ids

import type { VaultItems } from "../vault";
import type { IndianState } from "./api";

// The owner's vault, by item name (src/vault.ts vaultItems).
export type OwnerVault = VaultItems;

const APP_KEY_ITEM = "nodemaven:app-key";
const STATE_ITEM = "nodemaven:state";
const subUserItem = (userId: string) => `nodemaven:sub-user:${userId}`;

export interface AppKey {
  id: string;
  secret: string;
}

export interface SubUser {
  id: string;
  username: string;
  password: string;
}

export interface Link {
  ownerUserId: string;
  connectedAt: string;
  appKey: AppKey;
  state?: IndianState;
}

const parse = <T>(text: string | undefined, ok: (v: Record<string, unknown>) => boolean): T | undefined => {
  if (!text) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && ok(v as Record<string, unknown>) ? (v as T) : undefined;
  } catch {
    return undefined;
  }
};
const strings = (...names: string[]) => (v: Record<string, unknown>) => names.every((n) => typeof v[n] === "string" && v[n] !== "");

// The connection, or undefined when the card is not connected (no row, or a
// row whose key is not in the vault).
export async function readLink(db: D1Database, vault: OwnerVault): Promise<Link | undefined> {
  const row = await db.prepare("SELECT user_id, connected_at FROM nodemaven_connection WHERE only = 1").first<{ user_id: string; connected_at: string }>();
  if (!row) return undefined;
  const [key, state] = await Promise.all([vault.read(row.user_id, APP_KEY_ITEM), vault.read(row.user_id, STATE_ITEM)]);
  const appKey = parse<AppKey>(key, strings("id", "secret"));
  if (!appKey) return undefined;
  const chosen = parse<IndianState>(state, strings("code", "name"));
  return { ownerUserId: row.user_id, connectedAt: row.connected_at, appKey: { id: appKey.id, secret: appKey.secret }, ...(chosen ? { state: { code: chosen.code, name: chosen.name } } : {}) };
}

// A new connection, with no state chosen yet. Anything left of an earlier
// one goes first: in v1 everything tied to the old account is lost (AKS-32).
export async function saveAppKey(db: D1Database, vault: OwnerVault, ownerUserId: string, appKey: AppKey, now: Date): Promise<void> {
  const old = await readConnectionOwner(db);
  if (old) await clearRecords(db, vault, old);
  await vault.put(ownerUserId, APP_KEY_ITEM, JSON.stringify({ id: appKey.id, secret: appKey.secret }), now);
  await vault.remove(ownerUserId, STATE_ITEM);
  await db
    .prepare("INSERT INTO nodemaven_connection (only, user_id, connected_at) VALUES (1, ?1, ?2) ON CONFLICT (only) DO UPDATE SET user_id = excluded.user_id, connected_at = excluded.connected_at")
    .bind(ownerUserId, now.toISOString())
    .run();
}

export async function saveState(vault: OwnerVault, link: Link, state: IndianState, now: Date): Promise<void> {
  await vault.put(link.ownerUserId, STATE_ITEM, JSON.stringify({ code: state.code, name: state.name }), now);
}

async function clearRecords(db: D1Database, vault: OwnerVault, ownerUserId: string): Promise<void> {
  const subUsers = await readSubUserIds(db);
  await Promise.all([vault.remove(ownerUserId, APP_KEY_ITEM), vault.remove(ownerUserId, STATE_ITEM), ...subUsers.map((u) => vault.remove(ownerUserId, subUserItem(u)))]);
  await db.batch([db.prepare("DELETE FROM nodemaven_sub_users"), db.prepare("DELETE FROM nodemaven_connection")]);
}

export const clearLink = (db: D1Database, vault: OwnerVault, link: Pick<Link, "ownerUserId">): Promise<void> => clearRecords(db, vault, link.ownerUserId);

// Throws AppNotConfigured when the vault key is not set: one read of the
// owner's vault, which opens it.
export async function checkVaultOpens(vault: OwnerVault, ownerUserId: string): Promise<void> {
  await vault.read(ownerUserId, APP_KEY_ITEM);
}

// Whose vault the connection's records are in, even when its key item is
// missing (readLink then answers undefined), so Disconnect and a new Connect
// can still clear what is left of it.
export async function readConnectionOwner(db: D1Database): Promise<string | undefined> {
  return (await db.prepare("SELECT user_id FROM nodemaven_connection WHERE only = 1").first<{ user_id: string }>())?.user_id;
}

export async function readSubUser(db: D1Database, vault: OwnerVault, link: Link, userId: string): Promise<SubUser | undefined> {
  const row = await db.prepare("SELECT nodemaven_id FROM nodemaven_sub_users WHERE user_id = ?").bind(userId).first<{ nodemaven_id: string }>();
  if (!row) return undefined;
  const sub = parse<SubUser>(await vault.read(link.ownerUserId, subUserItem(userId)), strings("username", "password"));
  return sub ? { id: row.nodemaven_id, username: sub.username, password: sub.password } : undefined;
}

// The credentials go into the owner's vault before the row that says the
// sub-user exists, so a row always has them.
export async function saveSubUser(db: D1Database, vault: OwnerVault, link: Link, userId: string, sub: SubUser, now: Date): Promise<void> {
  await vault.put(link.ownerUserId, subUserItem(userId), JSON.stringify({ username: sub.username, password: sub.password }), now);
  await db
    .prepare("INSERT INTO nodemaven_sub_users (user_id, nodemaven_id, created_at) VALUES (?1, ?2, ?3) ON CONFLICT (user_id) DO UPDATE SET nodemaven_id = excluded.nodemaven_id, created_at = excluded.created_at")
    .bind(userId, sub.id, now.toISOString())
    .run();
}

export async function readSubUserIds(db: D1Database): Promise<string[]> {
  return (await db.prepare("SELECT user_id FROM nodemaven_sub_users ORDER BY created_at, user_id").all<{ user_id: string }>()).results.map((r) => r.user_id);
}
