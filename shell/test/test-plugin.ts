// The test-only provider plug-in: it exercises the proxy core with no
// network. It stands in for OpenRouter's provider id, mints a credential that
// looks like a secret (so tests can check it is never stored or logged), and
// answers each call from a queue of scripted replies.
import { env } from "cloudflare:test";
import { ConnectProblem, ProviderRefusal, type AccountInfo, type CallRecord, type ConnectionFields, type ProviderPlugin, type ProviderReply, type Usage } from "../src/proxy/plugin";
import { vaultSecrets, type SecretStore } from "../src/providers/secrets";
import { currentSnapshot, readSnapshotRows, readStoredCatalog, writeSnapshot } from "../src/prices/store";
import { CATALOG_VERSION, type OpenRouterCatalog } from "../src/prices/openrouter";
import type { Lines } from "../src/prices/tiers";
import type { PriceRow, Provider } from "../src/prices/types";
import { userFromAccess } from "../src/users";
import { latestTestWrite } from "../src/models/latest-tests";

export interface TestPlugin extends ProviderPlugin {
  // The account line its readAccount answers with, where it reads one
  // (`account` in the options); a test changes it to add credit.
  account?: AccountInfo;
  replies: Array<ProviderReply | Error>;
  calls: Array<{ credential: unknown; model: string; location: string; request: unknown; maxPrice?: { inputUsdPerMTok: number; outputUsdPerMTok: number } }>;
  minted: string[];
  // The provider's record of each call by its ID (readCallRecord): absent,
  // none yet; an Error, a refusal.
  records: Record<string, CallRecord | Error>;
  // The IDs readCallRecord was asked for, and with which credential.
  recordReads: Array<{ credential: unknown; callId: string }>;
  // What the account's allowed list (readAccountModels) answers: these IDs,
  // or an Error; unset, every model the price snapshot names.
  allowed?: string[] | Error;
  // How many times the allowed list was read.
  accountReads: number;
}

// Made per run; no real key is ever in the repository.
export const VAULT_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
export const testSecrets = (): SecretStore => vaultSecrets(env.DB, { VAULT_KEY });

// A $0 account, as OpenRouter's GET /api/v1/key reports one.
export const NO_CREDIT: AccountInfo = { freeTier: true, usageUsd: 0 };
// An account that has bought credit.
export const HAS_CREDIT: AccountInfo = { freeTier: false, usageUsd: 0 };

// `account`: the plug-in reads the account line (Ready's credit figure);
// without it, the plug-in cannot, and credit is no part of Ready.
// `noToolUse`: models the provider lists with no tool use.
// `searchFees`: each model that searches the web on its own, with its fee per search.
export const testPlugin = (
  provider: Provider = "openrouter",
  opts: { failMint?: boolean; refuseMint?: boolean; cannotCall?: string[]; routers?: string[]; account?: AccountInfo; noToolUse?: string[]; searchFees?: Record<string, number> } = {},
): TestPlugin => {
  const plugin: TestPlugin = {
    provider,
    version: `test-${provider}-1`,
    connectionFields: ["method", "key_hash"],
    priceSource: ["openrouter-models"],
    connect: {
      guide: {
        name: `Test ${provider}`, short: provider, steps: [], about: [], checkedOn: "2026-11-27", pages: [],
        revoke: "delete the test key.", revokeLinks: () => [{ label: "Your keys", href: "https://example.com/keys" }],
      },
      start: async ({ callbackUrl, consentState, creditLimitUsd }) => ({
        open: `https://consent.example.com/auth?callback_url=${encodeURIComponent(callbackUrl)}&state=${consentState}&limit=${creditLimitUsd}`,
        verifier: `verifier-${consentState}`,
      }),
      finish: async (verifier, returned) => {
        if (returned.get("code") !== `code-for-${verifier}`) throw new ConnectProblem("That authorization was refused.");
        return { fields: { method: "oauth_pkce", key_hash: "a".repeat(64) }, secret: `issued-key-${verifier}` };
      },
      // The account's live list (OpenRouter's /models/user): `allowed` where a
      // test sets it, else every model the current price snapshot names, so
      // nothing is left out; an Error is a list that cannot be read.
      readAccountModels: async () => {
        plugin.accountReads++;
        if (plugin.allowed instanceof Error) throw plugin.allowed;
        if (plugin.allowed) return plugin.allowed;
        const snapshot = await currentSnapshot(env.DB);
        if (!snapshot) return [];
        const [catalog, rows] = await Promise.all([readStoredCatalog(env.DB, snapshot.id), readSnapshotRows(env.DB, snapshot.id)]);
        return [...new Set([...(catalog?.models ?? []).map((m) => m.id), ...rows.map((r) => r.model)])];
      },
      canCall: (m) => !opts.cannotCall?.includes(m),
      noToolUse: (m) => (opts.noToolUse?.includes(m) ? "lists no tool support for it" : undefined),
      ...(opts.account ? { readAccount: async () => plugin.account } : {}),
      isRouter: (m) => opts.routers?.includes(m) ?? false,
      searchFee: (m) => opts.searchFees?.[m],
      notCallableReason: () => "the test plug-in cannot call it",
      replyModel: (body) => {
        const model = (body as { model?: unknown } | null)?.model;
        return typeof model === "string" ? model : undefined;
      },
      locations: () => ["global"],
      testRequest: () => ({ prompt: "test" }),
      promptRequest: (prompt, maxTokens) => ({ prompt, max_tokens: maxTokens }),
      replyText: () => "OK",
      classify: (f) => ({ reason: f.step === "credential" || f.status === 401 ? "not_set_up" : f.status === 429 ? "busy" : f.status === 402 ? "no_credits" : "refused", fix: "", links: [] }),
    },
    ...(opts.account ? { account: opts.account } : {}),
    replies: [],
    calls: [],
    minted: [],
    records: {},
    recordReads: [],
    accountReads: 0,
    async readCallRecord(credential, callId) {
      plugin.recordReads.push({ credential, callId });
      const record = plugin.records[callId];
      if (record instanceof Error) throw record;
      return record;
    },
    async mintCredential(connection: ConnectionFields) {
      if (opts.failMint) throw new Error(`grant revoked for ${connection.key_hash}`);
      if (opts.refuseMint) throw new ProviderRefusal({ step: "vault", status: 401, errorName: "no_key", message: "no key" });
      const credential = `minted-secret-${provider}-${crypto.randomUUID()}`;
      plugin.minted.push(credential);
      return credential;
    },
    async call(input) {
      plugin.calls.push({ credential: input.credential, model: input.model, location: input.location, request: input.request, ...(input.maxPrice ? { maxPrice: input.maxPrice } : {}) });
      const next = plugin.replies.shift() ?? ok({ input: 1000, output: 100 });
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return plugin;
};

export const ok = (usage: Partial<Usage>, body: unknown = { reply: "a test reply" }): ProviderReply => ({
  status: 200,
  body,
  usage: { input: 0, cachedInput: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, longPrompt: false, ...usage },
});
export const refused = (status: number, body: unknown = { error: { code: status, message: "Rate limited" } }): ProviderReply => ({ status, body, error: { name: `HTTP ${status}`, message: "Rate limited" } });

export const userFor = async (sub: string) => {
  const user = await userFromAccess(env.DB, { sub, email: `${sub}@example.com`, iss: "", aud: "", exp: 0 }, new Date());
  return user!;
};

export const row = (model: string, tokenKind: PriceRow["tokenKind"], usdPerMTok: number, longPrompt = false): PriceRow => ({
  provider: "openrouter", model, deployment: "global", region: "global", tokenKind, longPrompt, batch: false, usdPerMTok,
  source: "openrouter-models", dateRead: "2026-11-27", stale: false, disagreement: false,
});

// Three priced models and a catalog naming them and one the app cannot call.
// test-sonnet lists every kind at short- and long-prompt rates but has no
// long-prompt 1-hour cache write; test-luna and test-mini list only input and
// output.
export const TEST_CATALOG: OpenRouterCatalog = {
  version: CATALOG_VERSION,
  readAt: "2026-11-27T06:00:00.000Z",
  models: [
    { id: "openrouter/auto", name: "Auto router", router: true, tools: true },
    { id: "test-luna", name: "Test Luna", tools: true },
    { id: "test-mini", name: "Test Mini", tools: true },
    { id: "test-sonnet", name: "Test Sonnet", tools: true, longPromptFrom: 200_000 },
  ],
};

// The month's strength lines (prices/tiers.ts) as a refresh stores them,
// drawn so Test Luna ($0.14 typical: input and output blended 10:1) and Test
// Mini ($0.32) are Smallest, a model at $1/$4 or $2/$8 ($1.27, $2.55) Middle
// and Test Sonnet ($4.09) Strongest; a snapshot written with no lines of its
// own keeps these.
export const TEST_LINES: Lines = {
  lower: 0.5, upper: 3, lowerRaw: 0.5, upperRaw: 3, models: 3, month: "2026-11", computedAt: "2026-11-27T06:00:00.000Z",
};

export const seedPrices = () =>
  writeSnapshot(env.DB, {
    takenAt: "2026-11-27T06:00:00Z",
    status: "good",
    results: [],
    catalog: TEST_CATALOG,
    lines: TEST_LINES,
    rows: [
      row("test-sonnet", "input", 3),
      row("test-sonnet", "cached_input", 0.3),
      row("test-sonnet", "cache_write", 3.75),
      row("test-sonnet", "cache_write_1h", 6),
      row("test-sonnet", "output", 15),
      row("test-sonnet", "input", 6, true),
      row("test-sonnet", "cached_input", 0.6, true),
      row("test-sonnet", "cache_write", 7.5, true),
      row("test-sonnet", "output", 22.5, true),
      row("test-luna", "input", 0.1),
      row("test-luna", "output", 0.5),
      row("test-mini", "input", 0.25),
      row("test-mini", "output", 1),
    ],
  });

// Every row of every table, for checks that something is stored nowhere.
export async function dumpEveryTable(): Promise<Record<string, unknown[]>> {
  const { results: tables } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  const dump: Record<string, unknown[]> = {};
  for (const { name } of tables) dump[name] = (await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results;
  return dump;
}

// Records a model's latest call as passed (or failed) at `at`, as Test
// would; `used` as a task's own call would.
export const recordTest = (userId: string, model: string, state: "passed" | "failed" = "passed", at = "2026-11-27T09:00:00.000Z", used = false) =>
  latestTestWrite(
    env.DB,
    userId,
    "openrouter",
    model,
    state,
    state === "passed"
      ? { text: "Works now.", test: { at, location: "global", status: 200, costUsd: 0.000001 } }
      : { reason: "no_such_model", text: "No such model.", reply: { status: 404 }, ...(used ? { used: true as const } : {}) },
    new Date(at),
  ).run();
