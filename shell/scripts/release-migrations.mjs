#!/usr/bin/env node
// The release pipeline's look at the deployed D1 before it migrates
// (.github/workflows/release-shell.yml; design-v3 8.4). Needs
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (T10).
//
//   node scripts/release-migrations.mjs
//
// Reads which migrations the deployed database has applied (its
// `d1_migrations` table; none on a database never migrated), and prints, as
// JSON, the pending files in order and those among them that may change or
// remove existing data (src/release/migration-rules.ts). When any is
// pending, it also records D1's current Time Travel bookmark
// (`wrangler d1 time-travel info chief-of-staff --json`) in the output, so
// the release names the point to restore to whatever the migration does. It
// changes nothing.
//
// The database is the one bound as DB in the config SHELL_CONFIG names:
// wrangler.jsonc (the real app's `chief-of-staff`) when unset, or the
// sandbox's wrangler.sandbox.json (`chief-of-staff-sandbox`).
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { experimental_readRawConfig } from "wrangler";
import { changesData, pendingMigrations } from "../src/release/migration-rules.ts";

const CONFIG = process.env.SHELL_CONFIG || "wrangler.jsonc";
const wrangler = (args) => execFileSync("npx", ["wrangler", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

try {
  const database = (experimental_readRawConfig({ config: CONFIG }).rawConfig.d1_databases ?? []).find((d) => d.binding === "DB")?.database_name;
  if (!database) throw new Error(`${CONFIG} has no D1 database bound as DB`);
  const execute = (sql) => JSON.parse(wrangler(["d1", "execute", database, "--config", CONFIG, "--remote", "--json", "--command", sql])).at(-1).results;
  const tables = execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'");
  const applied = tables.length ? execute("SELECT name FROM d1_migrations").map((r) => r.name) : [];
  const pending = pendingMigrations(readdirSync("migrations"), applied);
  const changing = pending.filter((f) => changesData(readFileSync(`migrations/${f}`, "utf8")));
  const bookmark = pending.length ? JSON.parse(wrangler(["d1", "time-travel", "info", database, "--config", CONFIG, "--json"])).bookmark : null;
  if (pending.length && !bookmark) throw new Error("Time Travel gave no bookmark; not migrating without one");
  console.log(JSON.stringify({ pending, changesData: changing, bookmark }));
} catch (error) {
  console.error(`release-migrations: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
