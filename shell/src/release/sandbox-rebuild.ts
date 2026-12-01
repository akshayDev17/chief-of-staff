// The sandbox's clean database (T122, ADR-020.5; README "The sandbox"), as
// plain functions; scripts/sandbox-rebuild.mjs runs them against the
// sandbox's D1 on every sandbox deploy.
//
//   rebuildRefusal(config, base, sandbox) -> why not, or undefined   only the sandbox's own database
//   keptRowsQuery(table) -> SQL                                        the rows a rebuild carries
//   wipeStatements(tables) -> SQL[]                                    every table dropped, newest first
//   restoreStatements(table, rows, columns) -> SQL[]                   the rows put back, by common columns
//   tooLong(statements) -> SQL[]                                       statements D1 would refuse
//
// Each sandbox deploy empties the sandbox's database in place, applies the
// branch's own migrations folder to it, and puts back the owner's own rows
// the walks rely on, so the database always matches the deployed code and a
// dropped branch's tables and columns never outlive it. The database keeps
// its id, so its Time Travel history stays the undo for a rebuild.

type Raw = Record<string, unknown>;
type Entry = Record<string, unknown>;
export type Row = Record<string, unknown>;

// The rows every rebuild carries, parents first (each later table's user_id
// references users): the owner's identity, whose random id is bound into
// every vault seal and names their Chief object; the vault; the OpenRouter
// and NodeMaven connections; the budget; the model picks; and the
// unfinished runs, so the sandbox's run sweep still ends a previous branch's
// runs (src/agent/sandbox-runs.ts). Anything else is rebuilt empty: prices
// refill on Refresh model list or the daily refresh, the spend ledger
// restarts, and the deploy records its own agent image.
export const KEPT_TABLES: readonly string[] = [
  "users",
  "vault_keys",
  "vault_items",
  "provider_connections",
  "nodemaven_connection",
  "nodemaven_sub_users",
  "provider_budgets",
  "task_routes",
  "user_models",
  "provider_model_lists",
  "model_price_caps",
  "model_latest_tests",
  "agent_runs",
];

const KEPT_WHERE: Record<string, string> = { agent_runs: "finished_at IS NULL" };

// D1's limit on one SQL statement ("Maximum SQL statement length | 100,000
// bytes (100 KB)", developers.cloudflare.com/d1/platform/limits/, modified
// 2026-11-30).
export const MAX_STATEMENT_BYTES = 100_000;

const NAME = /^[a-z_][a-z0-9_]*$/;
const quoteName = (name: string): string => {
  if (!NAME.test(name)) throw new Error(`not a table or column name this rebuild writes: ${JSON.stringify(name)}`);
  return `"${name}"`;
};

const d1Entry = (raw: Raw): Entry | undefined =>
  (Array.isArray(raw.d1_databases) ? (raw.d1_databases as Entry[]) : []).find((d) => typeof d === "object" && d !== null && d.binding === "DB");

const definedText = (raw: Raw, constant: string): string => {
  const literal = (raw.define as Entry | undefined)?.[constant];
  if (typeof literal !== "string") return "";
  try {
    const text: unknown = JSON.parse(literal);
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
};

// Refuses unless `config` (the file SHELL_CONFIG names) binds, as DB, the
// very database wrangler.sandbox.jsonc names (`sandbox`), by name and id, and
// none of the real app's (wrangler.jsonc, `base`), and its pages carry the
// sandbox's label. A rebuild drops every table, so it runs on nothing else.
export function rebuildRefusal(config: Raw, base: Raw, sandbox: Raw): string | undefined {
  const db = d1Entry(config);
  const own = d1Entry(sandbox);
  const real = d1Entry(base);
  if (!db || typeof db.database_name !== "string" || typeof db.database_id !== "string") return "the config binds no D1 database as DB";
  if (!own || db.database_name !== own.database_name || db.database_id !== own.database_id) {
    return `the config's database ${db.database_name} is not the sandbox's own (wrangler.sandbox.jsonc)`;
  }
  if (real && (db.database_name === real.database_name || db.database_id === real.database_id)) {
    return `the config's database ${db.database_name} is the real app's`;
  }
  if (definedText(config, "COS_DEPLOYMENT_LABEL") !== "Sandbox") return "the config is not the sandbox's: its pages carry no Sandbox label";
  return undefined;
}

export const keptRowsQuery = (table: string): string =>
  `SELECT * FROM ${quoteName(table)}${KEPT_WHERE[table] ? ` WHERE ${KEPT_WHERE[table]}` : ""}`;

// Every table but SQLite's own (sqlite_*) and D1's reserved ones (_cf_*),
// given newest first (sqlite_master's rowid, descending): a child table is
// dropped before the parent its foreign keys name, as SQLite's drop of a
// child checks its parent ("no such table: main.users" in the other order,
// PRAGMA defer_foreign_keys or not; local D1, 2026-12-01). The
// AUTOINCREMENT counters go too, so the rebuilt tables count from 1.
export function wipeStatements(tablesNewestFirst: readonly string[]): string[] {
  const drop = tablesNewestFirst.filter((t) => !t.startsWith("sqlite_") && !t.startsWith("_cf_"));
  if (!drop.length) return [];
  const counters = tablesNewestFirst.includes("sqlite_sequence") ? ["DELETE FROM sqlite_sequence"] : [];
  return [...drop.map((t) => `DROP TABLE ${quoteName(t)}`), ...counters];
}

const literal = (value: unknown, where: string): string => {
  if (value === null) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`${where} holds a value this rebuild cannot write back (${typeof value})`);
};

// One INSERT per row, naming only the columns the rebuilt table has: a
// column a dropped branch added is left behind with its table, and a column
// the new schema adds takes its default. `wrangler d1 execute` takes no
// bound parameters, so each value is written as an SQL literal.
export function restoreStatements(table: string, rows: readonly Row[], columns: readonly string[]): string[] {
  const has = new Set(columns);
  return rows.map((row) => {
    const names = Object.keys(row).filter((c) => has.has(c));
    const values = names.map((c) => literal(row[c], `${table}.${c}`));
    return `INSERT INTO ${quoteName(table)} (${names.map(quoteName).join(", ")}) VALUES (${values.join(", ")})`;
  });
}

export const tooLong = (statements: readonly string[]): string[] =>
  statements.filter((s) => new TextEncoder().encode(s).length > MAX_STATEMENT_BYTES);
