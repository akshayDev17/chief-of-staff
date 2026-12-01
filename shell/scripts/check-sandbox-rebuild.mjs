#!/usr/bin/env node
// `make rebuild-check` (part of `make test`): runs scripts/sandbox-rebuild.mjs
// for real against local D1 databases (in the directory given), the way the
// sandbox pipeline runs it against the sandbox's, and checks that a dropped
// branch's table and column are gone after it, the schema is a fresh
// database's, the carried rows are back under the same ids while everything
// else is empty, a rebuild of an empty database and a second rebuild both
// work, and it refuses, changing nothing, any config but the sandbox's.
// Every row is made up. No account is touched.
//
//   node scripts/check-sandbox-rebuild.mjs <dir>
import { execFileSync, spawnSync } from "node:child_process";
import { deepStrictEqual } from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { experimental_readRawConfig } from "wrangler";
import { sandboxConfig } from "../src/release/sandbox-config.ts";

const [dirArg] = process.argv.slice(2);
if (!dirArg) throw new Error("usage: check-sandbox-rebuild.mjs <dir>");
const dir = resolve(dirArg);
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "migrations"), { recursive: true });

const files = readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort();
for (const f of files) copyFileSync(join("migrations", f), join(dir, "migrations", f));
const read = (config) => experimental_readRawConfig({ config }).rawConfig;
const config = sandboxConfig(read("wrangler.jsonc"), read("wrangler.sandbox.jsonc"));
config.d1_databases[0].migrations_dir = join(dir, "migrations");
const CONFIG = join(dir, "wrangler.sandbox.json");
writeFileSync(CONFIG, JSON.stringify(config));
const DB = config.d1_databases[0].database_name;

const local = (name) => ["--local", "--persist-to", join(dir, name)];
// d1(<database dir>, "<subcommand, one or two words>", ...flags)
const d1 = (name, sub, ...flags) =>
  execFileSync("npx", ["wrangler", "d1", ...sub.split(" "), DB, "--config", CONFIG, ...local(name), ...flags], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, CI: "1" },
  });
const query = (name, sql) => JSON.parse(d1(name, "execute", "--yes", "--json", "--command", sql)).at(-1).results;
const rebuild = (name, shellConfig = CONFIG) =>
  spawnSync("node", ["scripts/sandbox-rebuild.mjs", ...local(name)], { encoding: "utf8", env: { ...process.env, SHELL_CONFIG: shellConfig } });
const rebuilt = (name) => {
  const run = rebuild(name);
  if (run.status !== 0) throw new Error(`the rebuild of ${name} failed:\n${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
};
const schema = (name) =>
  query(name, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name <> 'sqlite_sequence' ORDER BY type, name");

// The reference: every migration on a fresh database.
d1("fresh", "migrations apply");
const fresh = schema("fresh");

// The sandbox as a dropped branch left it: its own migration (a table, and a
// column on a carried table), the owner's rows, a finished and an
// unfinished run, and rows nothing carries.
const U = "00000000-0000-4000-8000-000000000001";
const T = "2026-12-01T00:00:00Z";
writeFileSync(
  join(dir, "migrations", "9999_dropped_branch.sql"),
  "CREATE TABLE dropped_branch (x INTEGER PRIMARY KEY AUTOINCREMENT, y TEXT);\nALTER TABLE provider_connections ADD COLUMN dropped_column TEXT;\n",
);
d1("sandbox", "migrations apply");
query(
  "sandbox",
  [
    `INSERT INTO users (id, access_subject, email, created_at) VALUES ('${U}', 'persona-morgan-sample', 'morgan.o''sample@example.com', '${T}')`,
    `INSERT INTO vault_keys (user_id, wrapped_key, created_at) VALUES ('${U}', 'made-up wrapped key', '${T}')`,
    `INSERT INTO vault_items (user_id, name, sealed, updated_at) VALUES ('${U}', 'provider-key:openrouter', 'made-up sealed value', '${T}')`,
    `INSERT INTO vault_items (user_id, name, sealed, updated_at) VALUES ('${U}', 'nodemaven:app-key', 'made-up sealed value', '${T}')`,
    `INSERT INTO provider_connections (user_id, provider, fields, plugin_version, connected_at, has_credit, dropped_column) VALUES ('${U}', 'openrouter', '{"a":"b"}', 'example-1', '${T}', 1, 'left behind')`,
    `INSERT INTO provider_budgets (user_id, provider, monthly_usd, set_how, set_at) VALUES ('${U}', 'openrouter', 7.5, 'typed', '${T}')`,
    `INSERT INTO task_routes (user_id, task, main_provider, main_model, set_how, set_at) VALUES ('${U}', 'match', 'openrouter', 'example/model', 'accepted', '${T}')`,
    `INSERT INTO nodemaven_connection (only, user_id, connected_at) VALUES (1, '${U}', '${T}')`,
    `INSERT INTO nodemaven_sub_users (user_id, nodemaven_id, created_at) VALUES ('${U}', 'example-sub-user', '${T}')`,
    `INSERT INTO agent_runs (run_id, user_id, type, image_tag, started_at) VALUES ('run-open', '${U}', 'example', 'agent-v0.0.0-1', '${T}')`,
    `INSERT INTO agent_runs (run_id, user_id, type, image_tag, started_at, finished_at) VALUES ('run-done', '${U}', 'example', 'agent-v0.0.0-1', '${T}', '${T}')`,
    `INSERT INTO price_snapshots (taken_at, status, results) VALUES ('${T}', 'good', '[]')`,
    `INSERT INTO dropped_branch (y) VALUES ('a')`,
  ].join(";\n"),
);
rmSync(join(dir, "migrations", "9999_dropped_branch.sql"));

// Refused, changing nothing: the real app's config, and SHELL_CONFIG unset.
const counts = () => query("sandbox", "SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM dropped_branch) AS dropped");
for (const shellConfig of ["wrangler.jsonc", ""]) {
  const run = rebuild("sandbox", shellConfig);
  deepStrictEqual(run.status, 1, `SHELL_CONFIG=${shellConfig || "(unset)"} was not refused`);
}
deepStrictEqual(counts(), [{ users: 1, dropped: 1 }]);

const result = rebuilt("sandbox");
deepStrictEqual(result.bookmark, null);
deepStrictEqual(result.migrations, files);
deepStrictEqual(result.carried, {
  users: 1,
  vault_keys: 1,
  vault_items: 2,
  provider_connections: 1,
  nodemaven_connection: 1,
  nodemaven_sub_users: 1,
  provider_budgets: 1,
  task_routes: 1,
  user_models: 0,
  provider_model_lists: 0,
  model_price_caps: 0,
  model_latest_tests: 0,
  agent_runs: 1,
});
deepStrictEqual(result.leftBehind, { provider_connections: ["dropped_column"] });
deepStrictEqual(schema("sandbox"), fresh);
deepStrictEqual(query("sandbox", "SELECT id, email FROM users"), [{ id: U, email: "morgan.o'sample@example.com" }]);
deepStrictEqual(query("sandbox", "SELECT name, sealed FROM vault_items WHERE user_id = (SELECT id FROM users) ORDER BY name"), [
  { name: "nodemaven:app-key", sealed: "made-up sealed value" },
  { name: "provider-key:openrouter", sealed: "made-up sealed value" },
]);
deepStrictEqual(query("sandbox", "SELECT fields, has_credit FROM provider_connections"), [{ fields: '{"a":"b"}', has_credit: 1 }]);
deepStrictEqual(query("sandbox", "SELECT monthly_usd FROM provider_budgets"), [{ monthly_usd: 7.5 }]);
deepStrictEqual(query("sandbox", "SELECT run_id FROM agent_runs"), [{ run_id: "run-open" }]);
deepStrictEqual(query("sandbox", "SELECT count(*) AS n FROM price_snapshots"), [{ n: 0 }]);

// Again, on the database it just rebuilt: the same rows, the same schema.
const again = rebuilt("sandbox");
deepStrictEqual([again.carried, again.leftBehind], [result.carried, {}]);
deepStrictEqual(schema("sandbox"), fresh);

// An empty database: nothing to drop or carry; it gets every migration.
const empty = rebuilt("empty");
deepStrictEqual([empty.dropped, empty.migrations, empty.carried], [0, files, {}]);
deepStrictEqual(schema("empty"), fresh);

rmSync(dir, { recursive: true, force: true });
console.log("rebuild-check: ok");
