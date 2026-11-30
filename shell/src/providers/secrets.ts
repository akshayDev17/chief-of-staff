// Each provider connection's one secret, in the user's own vault
// (src/vault.ts, design-v3 11.3): the key the provider issued the app when
// the user authorized it (OpenRouter's OAuth PKCE), and, while the user is on
// the provider's consent page, the PKCE verifier. Nothing else reads or
// writes these items, and nothing here is ever shown, logged or sent to the
// browser.
//
// The vault key is the Worker secret VAULT_KEY (32 random bytes, base64).
// Without it nothing can be sealed or opened, and Connect says the app's own
// side is not set up.

import { vaultItems } from "../vault";

export interface VaultEnv {
  VAULT_KEY?: string;
}

export type SecretKind = "key" | "verifier";

export interface SecretStore {
  put(userId: string, provider: string, kind: SecretKind, value: string, now: Date): Promise<void>;
  read(userId: string, provider: string, kind: SecretKind): Promise<string | undefined>;
  remove(userId: string, provider: string, kind: SecretKind): Promise<void>;
}

const itemName = (provider: string, kind: SecretKind): string => `provider-${kind}:${provider}`;

export function vaultSecrets(db: D1Database, env: VaultEnv): SecretStore {
  const items = vaultItems(db, env);
  return {
    put: (userId, provider, kind, value, now) => items.put(userId, itemName(provider, kind), value, now),
    read: (userId, provider, kind) => items.read(userId, itemName(provider, kind)),
    remove: (userId, provider, kind) => items.remove(userId, itemName(provider, kind)),
  };
}
