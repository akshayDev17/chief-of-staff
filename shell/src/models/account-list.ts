// The models one user's own provider account offers (the owner's scout,
// 2026-11-27: OpenRouter's public list "can include models this user's
// settings would refuse"). Read with the user's own key from OpenRouter's
// /models/user, which honours the account's provider preferences, privacy
// settings and guardrails, back from the provider's consent page
// (providers/check.ts), on Refresh model list, each time Model for each task
// opens or saves (readAllowedLive), and once after a task's call the provider
// refused because of those settings (models/tasks.ts callTask).
// The model list still shows every model OpenRouter lists; one the account
// leaves out cannot be chosen, and says why.
//
//   readAccountList(db, userId, provider) -> AccountList | undefined
//   refreshAccountList(db, plugins, userId, provider, now) -> AccountList | { problem }
//   readAllowedLive(db, plugins, userId, now) -> why a list was not read | undefined
//   saveAccountList(db, userId, provider, ids, now)   what a read returned
//   deleteAccountList(db, userId, provider)   on Disconnect

import { PROVIDERS, type Provider } from "../prices/types";
import { readConnection } from "../proxy/connections";
import { ProviderRefusal, type PluginRegistry } from "../proxy/plugin";
import { forgetSettingsRefusals } from "./latest-tests";

export interface AccountList {
  readAt: string;
  models: Set<string>;
}

export async function readAccountList(db: D1Database, userId: string, provider: Provider): Promise<AccountList | undefined> {
  const r = await db
    .prepare("SELECT read_at, models FROM provider_model_lists WHERE user_id = ? AND provider = ?")
    .bind(userId, provider)
    .first<{ read_at: string; models: string }>();
  return r ? { readAt: r.read_at, models: new Set(JSON.parse(r.models) as string[]) } : undefined;
}

export async function refreshAccountList(
  db: D1Database,
  plugins: PluginRegistry,
  userId: string,
  provider: Provider,
  now: Date,
): Promise<AccountList | { problem: string; details?: string }> {
  const plugin = plugins[provider];
  const connection = await readConnection(db, userId, provider);
  if (!plugin || !connection) return { problem: "That provider is not connected." };
  let ids: string[];
  try {
    ids = await plugin.connect.readAccountModels(await plugin.mintCredential(connection, { userId }));
  } catch (error) {
    const said = error instanceof ProviderRefusal ? ` (${error.refusal.status} ${error.refusal.errorName}${error.refusal.message ? `: ${error.refusal.message}` : ""})` : "";
    const short = plugin.connect.guide.short;
    return { problem: `Showing ${short}'s public list.`, details: `${short} did not give your account's model list${said}; the list below is its public one.` };
  }
  const before = await readAccountList(db, userId, provider);
  const list = await saveAccountList(db, userId, provider, ids, now);
  // A model the settings allow again is no longer marked blocked by them.
  if (before) await forgetSettingsRefusals(db, userId, provider, ids.filter((id) => !before.models.has(id)), (m) => plugin.connect.isRouter?.(m) === true);
  return list;
}

// The allowed lists of every provider the user is connected to, read live
// now: once when Model for each task opens, and once before its Save, Accept
// all or free tap writes a choice, never on a timer (the owner, 2026-11-29).
// Returns why one could not be read, where one could not; that list stays as
// it was last read.
export async function readAllowedLive(db: D1Database, plugins: PluginRegistry, userId: string, now: Date): Promise<string | undefined> {
  const connected = await Promise.all(
    PROVIDERS.filter((p) => plugins[p]).map(async (p) => ((await readConnection(db, userId, p)) ? p : undefined)),
  );
  const reads = await Promise.all(connected.filter((p): p is Provider => p !== undefined).map((p) => refreshAccountList(db, plugins, userId, p, now)));
  const failed = reads.find((r): r is { problem: string; details?: string } => "problem" in r);
  return failed?.details;
}

export async function saveAccountList(db: D1Database, userId: string, provider: Provider, ids: readonly string[], now: Date): Promise<AccountList> {
  await db
    .prepare(
      `INSERT INTO provider_model_lists (user_id, provider, read_at, models) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (user_id, provider) DO UPDATE SET read_at = excluded.read_at, models = excluded.models`,
    )
    .bind(userId, provider, now.toISOString(), JSON.stringify(ids))
    .run();
  return { readAt: now.toISOString(), models: new Set(ids) };
}

export async function deleteAccountList(db: D1Database, userId: string, provider: Provider): Promise<void> {
  await db.prepare("DELETE FROM provider_model_lists WHERE user_id = ? AND provider = ?").bind(userId, provider).run();
}
