#!/usr/bin/env node
// `make release-deploy-check` (part of `make test`): runs scripts/agent-images.mjs
// for real with a stand-in `npx` that answers `wrangler d1 execute` from a
// canned table (and, for recording, from a real SQLite database holding
// migration 0018), and checks that a release's config carries every kept tag in
// the agent image map, that a kept tag in a seam this Worker does not speak
// stops the release, that an image in such a seam is never recorded, that
// recording the same image again passes and another under its tag does not,
// that a live check passes for a release only on its own Worker version,
// and that retiring keeps the current tag, the previous one and any an
// unfinished run uses (migration 0021). No account is touched.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const shell = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(shell, "scripts", "agent-images.mjs");
const fail = (message) => {
  console.error(`check-agent-images: ${message}`);
  process.exit(1);
};

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const row = (tag, hex, seam) => ({ tag, digest: `sha256:${hex.repeat(64)}`, seam });

const dir = mkdtempSync(join(tmpdir(), "cos-agent-images-"));
try {
  const sqlLog = join(dir, "sql");
  const argsLog = join(dir, "args");
  const rows = join(dir, "rows.json");
  // The stand-in npx: `wrangler d1 execute ... --command <sql>` answers with
  // rows.json and logs the SQL, and every call's arguments; nothing else is
  // expected.
  writeFileSync(
    join(dir, "npx"),
    `#!/usr/bin/env bash\nfor a in "$@"; do last="$a"; done\nprintf '%s\\n' "$last" >> "${sqlLog}"\nprintf '%s\\n' "\${*:1:6}" >> "${argsLog}"\nprintf '[{"results": %s, "success": true}]' "$(cat "${rows}")"\n`,
  );
  chmodSync(join(dir, "npx"), 0o755);
  // A config as wrangler.jsonc is, and one as the sandbox's
  // wrangler.sandbox.json is (scripts/sandbox-config.mjs).
  const config = (name, database, container) =>
    `// test\n${JSON.stringify({
      name,
      main: "src/index.ts",
      d1_databases: [{ binding: "DB", database_name: database, database_id: "11111111-1111-1111-1111-111111111111" }],
      containers: [{ name: container, scheduling_policy: "durable_object" }],
      exports: { Run: { type: "durable-object", storage: "sqlite", container } },
    })}\n`;
  writeFileSync(join(dir, "wrangler.jsonc"), config("x", "chief-of-staff", "agent"));
  writeFileSync(join(dir, "wrangler.sandbox.json"), config("x-sandbox", "chief-of-staff-sandbox", "sandbox-agent"));
  const run = (args, kept, env = {}) => {
    writeFileSync(rows, JSON.stringify(kept));
    rmSync(sqlLog, { force: true });
    rmSync(argsLog, { force: true });
    return spawnSync("node", [script, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, ...env },
    });
  };

  const kept = [row("agent-v0.1.0-1", "a", 1), row("agent-v0.1.0-2", "b", 1)];
  const done = run(["release-config", "wrangler.release.json"], kept);
  if (done.status !== 0) fail(`release-config failed: ${done.stderr}`);
  if (JSON.parse(done.stdout.trim().split("\n").at(-1)).tags.join() !== "agent-v0.1.0-1,agent-v0.1.0-2") fail(`release-config printed ${done.stdout}`);
  const images = JSON.parse(readFileSync(join(dir, "wrangler.release.json"), "utf8")).containers[0].images;
  if (Object.keys(images).join() !== "agent-v0.1.0-1,agent-v0.1.0-2") fail(`the map holds ${Object.keys(images)}`);
  if (images["agent-v0.1.0-1"].image !== `registry.cloudflare.com/${ACCOUNT}/chief-of-staff-agent@sha256:${"a".repeat(64)}`) fail(`the map pins ${images["agent-v0.1.0-1"].image}`);
  if (readFileSync(argsLog, "utf8").trim() !== "wrangler d1 execute chief-of-staff --config wrangler.jsonc") fail(`it read ${readFileSync(argsLog, "utf8")}`);

  // The sandbox: its own database and its own registry repository, never the
  // real app's.
  const sandbox = run(["release-config", "wrangler.release.json"], kept, { SHELL_CONFIG: "wrangler.sandbox.json" });
  if (sandbox.status !== 0) fail(`the sandbox's release-config failed: ${sandbox.stderr}`);
  if (readFileSync(argsLog, "utf8").trim() !== "wrangler d1 execute chief-of-staff-sandbox --config wrangler.sandbox.json") fail(`the sandbox read ${readFileSync(argsLog, "utf8")}`);
  const sandboxed = JSON.parse(readFileSync(join(dir, "wrangler.release.json"), "utf8"));
  if (sandboxed.name !== "x-sandbox" || sandboxed.containers[0].name !== "sandbox-agent") fail(`the sandbox's config is ${JSON.stringify(sandboxed)}`);
  if (sandboxed.containers[0].images["agent-v0.1.0-1"].image !== `registry.cloudflare.com/${ACCOUNT}/chief-of-staff-sandbox-agent@sha256:${"a".repeat(64)}`) fail(`the sandbox's map pins ${sandboxed.containers[0].images["agent-v0.1.0-1"].image}`);

  rmSync(join(dir, "wrangler.release.json"));
  const refused = run(["release-config", "wrangler.release.json"], [...kept, row("agent-v0.3.0-1", "c", 3)]);
  if (refused.status === 0 || !refused.stderr.includes("agent-v0.3.0-1 (seam 3)")) fail(`a kept tag in seam 3 did not stop the release: ${refused.stderr}`);
  if (existsSync(join(dir, "wrangler.release.json"))) fail("it wrote a release config anyway");

  const by = "https://github.com/owner/chief-of-staff/actions/runs/1";
  const unspoken = run(["record", "agent-v0.3.0-1", `sha256:${"c".repeat(64)}`, "3", "prompts-v1", "a".repeat(40), by], []);
  if (unspoken.status === 0 || !unspoken.stderr.includes("release the Worker that speaks it first")) fail(`an image in seam 3 was recorded: ${unspoken.stderr}`);
  if (existsSync(sqlLog)) fail("it ran SQL for an image it refused");

  // Recording, on a real SQLite database holding migration 0018: a second
  // stand-in npx runs each statement there, so its constraints hold as on
  // D1. A re-run records the same image again and passes, leaving one row;
  // a different image under a kept tag is refused and changes nothing.
  const d1 = join(dir, "d1.sqlite");
  const d1Bin = join(dir, "d1-bin");
  mkdirSync(d1Bin);
  const DatabaseSync = (await import("node:sqlite")).DatabaseSync;
  const db = new DatabaseSync(d1);
  db.exec(readFileSync(join(shell, "migrations", "0018_create_agent_images.sql"), "utf8"));
  db.close();
  writeFileSync(
    join(d1Bin, "d1.mjs"),
    `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(d1)});
const results = db.prepare(process.argv.at(-1)).all();
process.stdout.write(JSON.stringify([{ results, success: true }]));
`,
  );
  writeFileSync(join(d1Bin, "npx"), `#!/usr/bin/env bash
exec node --no-warnings "${join(d1Bin, "d1.mjs")}" "$@"
`);
  chmodSync(join(d1Bin, "npx"), 0o755);
  const record = (digest, prompts) =>
    spawnSync("node", [script, "record", "agent-v0.1.0-1", digest, "1", prompts, "a".repeat(40), by], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${d1Bin}:${process.env.PATH}`, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
    });
  const keptRows = () => {
    const read = new DatabaseSync(d1);
    const rows = read.prepare("SELECT tag, digest, prompts FROM agent_images").all();
    read.close();
    return JSON.stringify(rows);
  };
  const digestA = `sha256:${"a".repeat(64)}`;
  const first = record(digestA, "prompts-v1");
  if (first.status !== 0) fail(`recording an image failed: ${first.stderr}`);
  const recorded = keptRows();
  const again = record(digestA, "prompts-v1");
  if (again.status !== 0) fail(`recording the same image again failed: ${again.stderr}`);
  if (keptRows() !== recorded) fail(`recording the same image again changed the kept images: ${keptRows()}`);
  for (const [digest, prompts] of [
    [`sha256:${"b".repeat(64)}`, "prompts-v1"],
    [digestA, "prompts-v2"],
  ]) {
    const other = record(digest, prompts);
    if (other.status === 0 || !other.stderr.includes("agent-v0.1.0-1 is already kept as another image")) fail(`another image under a kept tag was recorded: ${other.stderr}`);
    if (keptRows() !== recorded) fail(`refusing another image changed the kept images: ${keptRows()}`);
  }

  // A live check answered by a Worker version: it passes only on the
  // version the release names, when it names one.
  const answered = [{ id: 7, done_at: "2026-11-29T00:01:00Z", ok: 1, worker_version: "v-old", worker_tag: "shell-v0.1.0-6", result: "{}" }];
  const anyVersion = run(["check", "agent-v0.1.0-1", by], answered);
  if (anyVersion.status !== 0) fail(`a passed check failed: ${anyVersion.stderr}`);
  const sameVersion = run(["check", "agent-v0.1.0-1", by, "shell-v0.1.0-6"], answered);
  if (sameVersion.status !== 0) fail(`a check on the named Worker version failed: ${sameVersion.stderr}`);
  const otherVersion = run(["check", "agent-v0.1.0-1", by, "shell-v0.1.0-7"], answered);
  if (otherVersion.status === 0 || !otherVersion.stderr.includes("ran on Worker version shell-v0.1.0-6, not shell-v0.1.0-7")) {
    fail(`a check another Worker version ran passed for the release: ${otherVersion.stderr}`);
  }

  // Retiring, on the same database with migration 0021: every kept tag but
  // the current one, the previous one, and one an unfinished run uses; a
  // second retire changes nothing.
  const retireDb = new DatabaseSync(d1);
  retireDb.exec(readFileSync(join(shell, "migrations", "0001_create_users.sql"), "utf8"));
  retireDb.exec(readFileSync(join(shell, "migrations", "0021_create_agent_runs.sql"), "utf8"));
  retireDb.exec("INSERT INTO users (id, access_subject, email, created_at) VALUES ('u-1', 'sub-1', 'morgan.sample@example.com', '2026-11-29T00:00:00Z')");
  for (const [n, hex] of [[2, "b"], [3, "c"], [4, "d"], [5, "e"]]) {
    retireDb.exec(`INSERT INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES ('agent-v0.1.0-${n}', 'sha256:${hex.repeat(64)}', 1, 'prompts-v1', '${"a".repeat(40)}', '2026-11-29T0${n}:00:00Z')`);
  }
  for (const n of [1, 2, 3, 4]) retireDb.exec(`INSERT INTO agent_image_releases (tag, kind, at, by) VALUES ('agent-v0.1.0-${n}', 'release', '2026-11-29T0${n}:30:00Z', '${by}')`);
  retireDb.exec("INSERT INTO agent_runs (run_id, user_id, type, image_tag, started_at) VALUES ('r-parked', 'u-1', 'proof', 'agent-v0.1.0-1', '2026-11-29T01:40:00Z')");
  retireDb.exec("INSERT INTO agent_runs (run_id, user_id, type, image_tag, started_at, finished_at) VALUES ('r-done', 'u-1', 'proof', 'agent-v0.1.0-2', '2026-11-29T02:40:00Z', '2026-11-29T02:50:00Z')");
  retireDb.close();
  const retire = () => spawnSync("node", [script, "retire"], { cwd: dir, encoding: "utf8", env: { PATH: `${d1Bin}:${process.env.PATH}`, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
  const retiredRows = () => {
    const read = new DatabaseSync(d1);
    const rows = read.prepare("SELECT tag FROM agent_images WHERE retired_at IS NOT NULL ORDER BY tag").all().map((r) => r.tag);
    read.close();
    return rows.join();
  };
  const retired = retire();
  if (retired.status !== 0) fail(`retire failed: ${retired.stderr}`);
  const said = JSON.parse(retired.stdout.trim().split("\n").at(-1));
  if (said.retired.join() !== "agent-v0.1.0-2,agent-v0.1.0-5" || JSON.stringify(said.inUse) !== '{"agent-v0.1.0-1":1}') fail(`retire printed ${retired.stdout}`);
  if (retiredRows() !== "agent-v0.1.0-2,agent-v0.1.0-5") fail(`retire retired ${retiredRows()}`);
  const retiredAgain = retire();
  if (retiredAgain.status !== 0 || JSON.parse(retiredAgain.stdout.trim().split("\n").at(-1)).retired.length !== 0) fail(`a second retire did something: ${retiredAgain.stdout}${retiredAgain.stderr}`);

  console.log("check-agent-images: 6 cases passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
