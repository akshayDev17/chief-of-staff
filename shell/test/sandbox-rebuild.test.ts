import { describe, expect, it } from "vitest";
import { KEPT_TABLES, MAX_STATEMENT_BYTES, PIECE_BYTES, keptRowsQuery, rebuildRefusal, restoreStatements, tooLong, wipeStatements } from "../src/release/sandbox-rebuild";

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
    expect(KEPT_TABLES).not.toContain("agent_images");
    expect(KEPT_TABLES).not.toContain("model_calls");
  });

  it("hold the current price snapshot after its parent, so saved models stay offered", () => {
    const at = (t: string) => KEPT_TABLES.indexOf(t);
    for (const child of ["model_price_rows", "openrouter_catalogs", "model_price_figures", "price_host_reads"]) expect(at(child)).toBeGreaterThan(at("price_snapshots"));
    expect(at("strength_lines")).toBeGreaterThan(-1);
  });

  it("are every row, but only the unfinished runs and the current snapshot's", () => {
    const current = "(SELECT id FROM price_snapshots WHERE status != 'rolled_back' ORDER BY id DESC LIMIT 1)";
    expect(keptRowsQuery("users")).toBe('SELECT * FROM "users"');
    expect(keptRowsQuery("strength_lines")).toBe('SELECT * FROM "strength_lines"');
    expect(keptRowsQuery("agent_runs")).toBe('SELECT * FROM "agent_runs" WHERE finished_at IS NULL');
    expect(keptRowsQuery("price_snapshots")).toBe(`SELECT * FROM "price_snapshots" WHERE id = ${current}`);
    expect(keptRowsQuery("openrouter_catalogs")).toBe(`SELECT * FROM "openrouter_catalogs" WHERE snapshot_id = ${current}`);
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
    expect(restoreStatements("provider_connections", rows, ["user_id", "provider", "fields", "has_credit", "budget", "left", "added_later"], ["user_id", "provider"])).toEqual([
      `INSERT INTO "provider_connections" ("user_id", "provider", "fields", "has_credit", "budget", "left") VALUES ('u1', 'openrouter', '{"a":"it''s"}', 1, 7.5, NULL)`,
    ]);
  });

  it("refuses a value it cannot write back", () => {
    expect(() => restoreStatements("t", [{ a: [1, 2] }], ["a"], [])).toThrow(/t\.a holds a value/);
    expect(() => restoreStatements("t", [{ a: Number.NaN }], ["a"], [])).toThrow(/t\.a/);
  });

  it("writes a long text value back in pieces by the primary key, none past D1's limit", () => {
    const catalog = `{"models":[${'{"id":"o\'brien/model","name":"é"},'.repeat(9000)}{}]}`;
    const statements = restoreStatements("openrouter_catalogs", [{ snapshot_id: 7, read_at: "2026-12-01", catalog }], ["snapshot_id", "read_at", "catalog"], ["snapshot_id"]);
    expect(statements[0]).toBe(`INSERT INTO "openrouter_catalogs" ("snapshot_id", "read_at", "catalog") VALUES (7, '2026-12-01', '')`);
    expect(statements.length).toBeGreaterThan(2);
    expect(tooLong(statements)).toEqual([]);
    const appended = statements.slice(1).map((u) => {
      const m = /^UPDATE "openrouter_catalogs" SET "catalog" = "catalog" \|\| '(.*)' WHERE "snapshot_id" = 7$/s.exec(u);
      expect(m).not.toBeNull();
      expect(new TextEncoder().encode(`'${m![1]}'`).length).toBeLessThanOrEqual(PIECE_BYTES + 2);
      return m![1]!.replaceAll("''", "'");
    });
    expect(appended.join("")).toBe(catalog);
  });

  it("refuses a long value in a table with no primary key, and finds a statement longer than D1 allows", () => {
    expect(() => restoreStatements("t", [{ a: "x".repeat(PIECE_BYTES) }], ["a"], [])).toThrow(/no primary key/);
    const long = `INSERT INTO "t" ("a") VALUES ('${"x".repeat(MAX_STATEMENT_BYTES)}')`;
    const [short] = restoreStatements("t", [{ a: "x" }], ["a"], []);
    expect(tooLong([short!, long])).toEqual([long]);
  });
});
