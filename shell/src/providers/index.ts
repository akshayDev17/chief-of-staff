// The registered provider plug-ins: one per "Connect <Provider>" button.
// OpenRouter is the only one (the owner, 2026-11-27). Its plug-in is given
// OpenRouter's own model list, stored with the current price snapshot
// (src/prices/openrouter.ts), which `readProviderPlugins` reads from D1 for
// each request, each model's hosts' most output (read only for a reply whose
// usage is unread: every streamed reply as it begins, and an unstreamed one
// that carried no usage), and the user's vault for the key OpenRouter issued
// (src/providers/secrets.ts).

import type { OpenRouterCatalog } from "../prices/openrouter";
import { currentSnapshot, readCurrentCatalog, readFigure } from "../prices/store";
import type { PluginRegistry } from "../proxy/plugin";
import { openrouterPlugin, type OpenRouterEnv } from "./openrouter";
import { vaultSecrets, type SecretStore, type VaultEnv } from "./secrets";

export type ProvidersEnv = OpenRouterEnv & VaultEnv;

export const providerPlugins = (
  env: ProvidersEnv,
  secrets: SecretStore,
  catalog: OpenRouterCatalog | undefined,
  fetcher: typeof fetch = fetch,
  readHostsMaxOutput?: (model: string) => Promise<number | undefined>,
): PluginRegistry => ({
  openrouter: openrouterPlugin(env, secrets, catalog, fetcher, readHostsMaxOutput),
});

// The largest `max_completion_tokens` over a model's hosts, from its figure
// beside the current price snapshot (src/prices/host-reads.ts); read only
// for a reply whose usage is unread, streamed (as it begins) or not.
export const readHostsMaxOutput = async (db: D1Database, model: string): Promise<number | undefined> => {
  const snapshot = await currentSnapshot(db);
  return snapshot ? (await readFigure(db, snapshot.id, { provider: "openrouter", model })).figure?.maxOutput : undefined;
};

export const readProviderPlugins = async (env: ProvidersEnv, db: D1Database): Promise<PluginRegistry> =>
  providerPlugins(env, vaultSecrets(db, env), await readCurrentCatalog(db), fetch, (model) => readHostsMaxOutput(db, model));
