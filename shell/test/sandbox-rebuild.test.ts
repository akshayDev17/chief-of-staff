import { describe, expect, it } from "vitest";
import { KEPT_TABLES, MAX_STATEMENT_BYTES, keptRowsQuery, rebuildRefusal, restoreStatements, tooLong, wipeStatements } from "../src/release/sandbox-rebuild";

const db = (database_name: string, database_id: string) => ({ d1_databases: [{ binding: "DB", database_name, database_id, migrations_dir: "migrations" }] });
const REAL = db("chief-of-staff", "11111111-1111-4111-8111-111111111111");
const SANDBOX = { ...db("chief-of-staff-sandbox", "22222222-2222-4222-8222-222222222222"), define: { COS_DEPLOYMENT_LABEL: '"Sandbox"' } };

describe("a rebuild runs on the sandbox's own database only", () => {
  it("passes the sandbox's config", () => {
    expect(rebuildRefusal(SANDBOX, REAL, SANDBOX)).toBeUndefined();
  });

  it("refuses the real app's database, by name or by id", () => {
    expect(rebuildRefusal({ ...REAL, define: SANDBOX.define }, REAL, SANDBOX)).toMatch(/not the sandbox's own/);
    const sameId = db("chief-of-staff-sandbox", "11111111-1111-4111-8111-111111111111");
    expect(rebuildRefusal({ ...sameId, define: SANDBOX.define }, REAL, sameId)).toMatch(/the real app's/);
    const sameName = db("chief-of-staff", "22222222-2222-4222-8222-222222222222");
    expect(rebuildRefusal({ ...sameName, define: SANDBOX.define }, REAL, sameName)).toMatch(/the real app's/);
  });

  it("refuses any database wrangler.sandbox.jsonc does not name, and a config without the Sandbox label", () => {
    const other = { ...db("chief-of-staff-sandbox", "33333333-3333-4333-8333-333333333333"), define: SANDBOX.define };
    expect(rebuildRefusal(other, REAL, SANDBOX)).toMatch(/not the sandbox's own/);
    expect(rebuildRefusal({ ...SANDBOX, define: {} }, REAL, SANDBOX)).toMatch(/no Sandbox label/);
    expect(rebuildRefusal({}, REAL, SANDBOX)).toMatch(/no D1 database/);
  });
});

describe("the rows a rebuild carries", () => {
  it("start with users, whose ids every vault seal binds, and hold the owner's connections, picks and unfinished runs", () => {
    expect(KEPT_TABLES[0]).toBe("users");
    expect(KEPT_TABLES).toEqual(expect.arrayContaining(["vault_keys", "vault_items", "provider_connections", "nodemaven_connection", "provider_budgets", "task_routes", "agent_runs"]));
    expect(KEPT_TABLES).not.toContain("price_snapshots");
    expect(KEPT_TABLES).not.toContain("agent_images");
  });

  it("are every row, but only the unfinished runs", () => {
    expect(keptRowsQuery("users")).toBe('SELECT * FROM "users"');
    expect(keptRowsQuery("agent_runs")).toBe('SELECT * FROM "agent_runs" WHERE finished_at IS NULL');
  });
});

describe("emptying the database", () => {
  it("drops every table newest first, then the AUTOINCREMENT counters, leaving SQLite's and D1's own", () => {
    expect(wipeStatements(["nodemaven_sub_users", "_cf_KV", "users", "sqlite_sequence", "d1_migrations"])).toEqual([
      'DROP TABLE "nodemaven_sub_users"',
      'DROP TABLE "users"',
      'DROP TABLE "d1_migrations"',
      "DELETE FROM sqlite_sequence",
    ]);
  });

  it("does nothing on an empty database", () => {
    expect(wipeStatements(["_cf_KV"])).toEqual([]);
    expect(wipeStatements([])).toEqual([]);
  });

  it("refuses a table name it would have to quote", () => {
    expect(() => wipeStatements(['x"; DROP TABLE users; --'])).toThrow(/not a table or column name/);
  });
});

describe("putting the carried rows back", () => {
  it("names only the columns the rebuilt table has, as SQL literals", () => {
    const rows = [{ user_id: "u1", provider: "openrouter", fields: '{"a":"it\'s"}', has_credit: 1, budget: 7.5, left: null, dropped_column: "x" }];
    expect(restoreStatements("provider_connections", rows, ["user_id", "provider", "fields", "has_credit", "budget", "left", "added_later"])).toEqual([
      `INSERT INTO "provider_connections" ("user_id", "provider", "fields", "has_credit", "budget", "left") VALUES ('u1', 'openrouter', '{"a":"it''s"}', 1, 7.5, NULL)`,
    ]);
  });

  it("refuses a value it cannot write back", () => {
    expect(() => restoreStatements("t", [{ a: [1, 2] }], ["a"])).toThrow(/t\.a holds a value/);
    expect(() => restoreStatements("t", [{ a: Number.NaN }], ["a"])).toThrow(/t\.a/);
  });

  it("finds a statement longer than D1 allows", () => {
    const [long] = restoreStatements("t", [{ a: "x".repeat(MAX_STATEMENT_BYTES) }], ["a"]);
    const [short] = restoreStatements("t", [{ a: "x" }], ["a"]);
    expect(tooLong([short!, long!])).toEqual([long]);
  });
});
