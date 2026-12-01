#!/usr/bin/env node
// The sandbox pipeline's clean database (.github/workflows/sandbox.yml; T122,
// ADR-020.5; README "The sandbox"; src/release/sandbox-rebuild.ts). Needs
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID; run in shell/ with
// SHELL_CONFIG=wrangler.sandbox.json (scripts/sandbox-config.mjs).
//
//   node scripts/sandbox-rebuild.mjs --remote
//   node scripts/sandbox-rebuild.mjs --local --persist-to <dir>   (make rebuild-check)
//
// Refused, touching nothing, unless SHELL_CONFIG binds the sandbox's own
// database (rebuildRefusal). Then, on that database only:
//
//   1. reads the rows every rebuild carries (KEPT_TABLES), from the tables
//      that exist, and stops, changing nothing, if one could not be written
//      back within D1's statement limit (a long text value goes back in
//      pieces, by the row's primary key);
//   2. records D1's Time Travel bookmark (remote only), the point to restore
//      to whatever the rebuild does; with none it stops, changing nothing;
//   3. drops every table, newest first, and the AUTOINCREMENT counters;
//   4. applies the branch's own migrations folder, all of it, to the empty
//      database (`wrangler d1 migrations apply`);
//   5. puts the carried rows back, naming only the columns the rebuilt
//      tables have, and checks each table's count.
//
// Prints, as JSON, the bookmark, the tables dropped, the migrations applied,
// each carried table's row count, and any carried column the rebuilt schema
// left behind; never a row. Wrangler's own output for the steps that carry
// rows is withheld (it can quote them): a failure there prints only SQLite's
// error code and message. After step 3, any failure prints the restore
// command with the bookmark.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_readRawConfig } from "wrangler";
import { KEPT_TABLES, keptRowsQuery, rebuildRefusal, restoreStatements, tooLong, wipeStatements } from "../src/release/sandbox-rebuild.ts";

const readTarget = (args) => {
  if (args.length === 1 && args[0] === "--remote") return args;
  if (args.length === 3 && args[0] === "--local" && args[1] === "--persist-to") return args;
  throw new Error("usage: sandbox-rebuild.mjs --remote | --local --persist-to <dir>");
};

// SQLite's own words from wrangler's output, never the statement it ran.
const sqliteError = (error) => {
  const text = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}`;
  return text.match(/[^\n'"]*(SQLITE_[A-Z_]+|constraint failed)[^\n'"]*/)?.[0]?.trim() || "no SQLite error in wrangler's output";
};

const CONFIG = process.env.SHELL_CONFIG;
let database = "<database>";
let bookmark = null;
let wiped = false;
const work = mkdtempSync(join(tmpdir(), "cos-sandbox-rebuild-"));
try {
  const target = readTarget(process.argv.slice(2));
  const remote = target[0] === "--remote";
  if (!CONFIG || CONFIG === "wrangler.jsonc") throw new Error("SHELL_CONFIG must name the sandbox's config (scripts/sandbox-config.mjs), never wrangler.jsonc");
  const read = (config) => experimental_readRawConfig({ config }).rawConfig;
  const config = read(CONFIG);
  const refusal = rebuildRefusal(config, read("wrangler.jsonc"), read("wrangler.sandbox.jsonc"));
  if (refusal) throw new Error(`${refusal}; nothing was changed`);
  database = config.d1_databases.find((d) => d.binding === "DB").database_name;

  const wrangler = (args, quiet = false) =>
    execFileSync("npx", ["wrangler", "d1", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", quiet ? "pipe" : "inherit"],
      env: { ...process.env, CI: "1" },
    });
  const on = [database, "--config", CONFIG, ...target];
  // Each statement's rows, in order: one wrangler call for many statements.
  const queries = (sqls) => (sqls.length ? JSON.parse(wrangler(["execute", ...on, "--yes", "--json", "--command", sqls.join(";\n")], true)).map((r) => r.results) : []);
  const query = (sql) => queries([sql])[0];
  const runFile = (statements, name, what) => {
    if (!statements.length) return;
    const file = join(work, name);
    writeFileSync(file, `${statements.join(";\n")};\n`, { mode: 0o600 });
    try {
      wrangler(["execute", ...on, "--yes", "--file", file], true);
    } catch (error) {
      throw new Error(`${what} failed: ${sqliteError(error)}`);
    }
  };
  const tablesNewestFirst = () => query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid DESC").map((r) => r.name);
  // Each table's columns, and its primary key's columns in key order.
  const columnsOf = (tables) =>
    Object.fromEntries(
      queries(tables.map((t) => `SELECT name, pk FROM pragma_table_info('${t}')`)).map((rows, i) => [
        tables[i],
        { names: rows.map((r) => r.name), key: rows.filter((r) => r.pk > 0).sort((a, b) => a.pk - b.pk).map((r) => r.name) },
      ]),
    );

  // 1. The carried rows, from the tables that exist.
  const before = tablesNewestFirst();
  const present = KEPT_TABLES.filter((t) => before.includes(t));
  const columnsBefore = columnsOf(present);
  const kept = queries(present.map(keptRowsQuery)).map((rows, i) => ({ table: present[i], rows, columns: columnsBefore[present[i]] }));
  const long = kept.flatMap(({ table, rows, columns }) => tooLong(restoreStatements(table, rows, columns.names, columns.key)).map(() => table));
  if (long.length) throw new Error(`a carried row of ${[...new Set(long)].join(", ")} is longer than one D1 statement allows; nothing was changed`);

  // 2. The undo.
  if (remote) {
    bookmark = JSON.parse(wrangler(["time-travel", "info", database, "--config", CONFIG, "--json"])).bookmark ?? null;
    if (!bookmark) throw new Error("Time Travel gave no bookmark; nothing was changed");
  }

  // 3. Empty, in place.
  const wipe = wipeStatements(before);
  wiped = wipe.length > 0;
  runFile(wipe, "wipe.sql", "emptying the database");
  const left = tablesNewestFirst().filter((t) => !t.startsWith("sqlite_") && !t.startsWith("_cf_"));
  if (left.length) throw new Error(`tables left after emptying: ${left.join(", ")}`);

  // 4. The branch's own migrations, all of them.
  try {
    wrangler(["migrations", "apply", ...on], true);
  } catch (error) {
    throw new Error(`applying the branch's migrations failed: ${sqliteError(error)}`);
  }
  const migrations = query("SELECT name FROM d1_migrations ORDER BY id").map((r) => r.name);

  // 5. The carried rows, back.
  const after = tablesNewestFirst();
  const columnsAfter = columnsOf(kept.map((k) => k.table).filter((t) => after.includes(t)));
  const carried = {};
  const leftBehind = {};
  const restore = [];
  for (const { table, rows, columns } of kept) {
    if (!after.includes(table)) {
      if (rows.length) leftBehind[table] = ["(table not in the branch's schema)"];
      continue;
    }
    const now = columnsAfter[table];
    const gone = columns.names.filter((c) => !now.names.includes(c));
    if (gone.length && rows.length) leftBehind[table] = gone;
    restore.push(...restoreStatements(table, rows, now.names, now.key));
    carried[table] = rows.length;
  }
  runFile(restore, "restore.sql", "putting the carried rows back");
  const tables = Object.keys(carried);
  const counts = queries(tables.map((t) => `SELECT count(*) AS n FROM "${t}"`)).map((rows) => rows[0].n);
  tables.forEach((table, i) => {
    if (counts[i] !== carried[table]) throw new Error(`${table} holds ${counts[i]} rows after the rebuild, not the ${carried[table]} carried`);
  });

  console.log(JSON.stringify({ bookmark, dropped: wipe.filter((s) => s.startsWith("DROP")).length, migrations, carried, leftBehind }));
} catch (error) {
  console.error(`sandbox-rebuild: ${error instanceof Error ? error.message : String(error)}`);
  if (wiped && bookmark) {
    console.error(
      `sandbox-rebuild: the sandbox's database was emptied; put it back as it was with ` +
        `\`npx wrangler d1 time-travel restore ${database} --bookmark=${bookmark}\` (README "The sandbox", "Its clean database")`,
    );
  }
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
