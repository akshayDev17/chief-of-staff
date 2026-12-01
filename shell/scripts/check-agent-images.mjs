#!/usr/bin/env node
// `make release-deploy-check` (part of `make test`): runs scripts/agent-images.mjs
// for real with a stand-in `npx` that answers `wrangler d1 execute` from a
// canned table (and, for recording, from a real SQLite database holding
// migration 0018), and checks that a release's config carries every kept tag in
// the agent image map, that a kept tag in a seam this Worker does not speak
// stops the release, that an image in such a seam is never recorded, that
// recording the same image again passes and another under its tag does not,
// that a live check passes for a release only on its own Worker version,
// asking again while another version answers or a ConnectTimeout fails it,
// failing at once on any other failure and plainly when its bound runs out,
// that retiring keeps the current tag, the previous one and any an
// unfinished run uses (migration 0021), and that the sandbox alone keeps
// only its own image in its map and forgets every other kept tag once no
// unfinished run uses one, while the real app's config still refuses
// (ADR-019.5). No account is touched.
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
  const refused = run(["release-config", "wrangler.release.json"], [...kept, row("agent-v0.2.0-3", "c", 2)]);
  if (refused.status === 0 || !refused.stderr.includes("agent-v0.2.0-3 (seam 2)")) fail(`a kept tag in seam 2 did not stop the release: ${refused.stderr}`);
  if (existsSync(join(dir, "wrangler.release.json"))) fail("it wrote a release config anyway");

  // The sandbox's release keeps only its own image in the map, whatever the
  // other kept tags' seams (ADR-019.5), and only a kept one; the real app's
  // config cannot ask for that, nor forget a tag.
  const sandboxKept = [...kept, row("agent-v0.2.0-3", "c", 2)];
  const own = run(["release-config", "wrangler.release.json", "sandbox", "agent-v0.1.0-2"], sandboxKept, { SHELL_CONFIG: "wrangler.sandbox.json" });
  if (own.status !== 0) fail(`the sandbox's release-config failed: ${own.stderr}`);
  const ownSaid = JSON.parse(own.stdout.trim().split("\n").at(-1));
  if (ownSaid.tags.join() !== "agent-v0.1.0-2" || ownSaid.leftOut.join() !== "agent-v0.1.0-1,agent-v0.2.0-3") fail(`the sandbox's release-config printed ${own.stdout}`);
  const ownMap = JSON.parse(readFileSync(join(dir, "wrangler.release.json"), "utf8")).containers[0].images;
  if (Object.keys(ownMap).join() !== "agent-v0.1.0-2") fail(`the sandbox's map holds ${Object.keys(ownMap)}`);
  rmSync(join(dir, "wrangler.release.json"));
  const notKept = run(["release-config", "wrangler.release.json", "sandbox", "agent-v0.1.0-9"], sandboxKept, { SHELL_CONFIG: "wrangler.sandbox.json" });
  if (notKept.status === 0 || !notKept.stderr.includes("agent-v0.1.0-9 is not a kept tag")) fail(`the sandbox's release-config took a tag that is not kept: ${notKept.stderr}`);
  if (existsSync(join(dir, "wrangler.release.json"))) fail("the sandbox wrote a release config for a tag that is not kept");
  for (const args of [["release-config", "wrangler.release.json", "sandbox", "agent-v0.1.0-2"], ["forget-others", "agent-v0.1.0-2"]]) {
    const realApp = run(args, [...kept, row("agent-v0.2.0-3", "c", 2)]);
    if (realApp.status === 0 || !realApp.stderr.includes("wrangler.jsonc is not the sandbox's config")) fail(`the real app's config ran ${args.join(" ")}: ${realApp.stderr}`);
    if (existsSync(sqlLog)) fail(`the real app's ${args[0]} read D1 before refusing`);
  }
  if (existsSync(join(dir, "wrangler.release.json"))) fail("the real app's config wrote a sandbox release config");

  const by = "https://github.com/owner/chief-of-staff/actions/runs/1";
  const unspoken = run(["record", "agent-v0.2.0-3", `sha256:${"c".repeat(64)}`, "2", "prompts-v1", "a".repeat(40), by], []);
  if (unspoken.status === 0 || !unspoken.stderr.includes("release the Worker that speaks it first")) fail(`an image in seam 2 was recorded: ${unspoken.stderr}`);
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

  // A live check, against a stand-in for the Worker's cron: each check the
  // script asks for gets the next answer in line, at once (so the script
  // never sleeps), and a check past the end of the line stays unanswered.
  // It passes only on the Worker version the release names, when it names
  // one. An answer from another version, or a check a ConnectTimeout
  // failed, is asked again and logged; any other failure fails at once; and
  // when CHECK_TIMEOUT_S runs out, the failure names the last answer.
  const cronBin = join(dir, "cron-bin");
  mkdirSync(cronBin);
  const answers = join(dir, "answers.json");
  const asked = join(dir, "asked");
  writeFileSync(
    join(cronBin, "cron.mjs"),
    `import { appendFileSync, readFileSync } from "node:fs";
const sql = process.argv.at(-1);
const reply = (results) => process.stdout.write(JSON.stringify([{ results, success: true }]));
if (sql.startsWith("INSERT INTO agent_image_checks")) {
  appendFileSync(${JSON.stringify(asked)}, "asked\\n");
  reply([{ id: readFileSync(${JSON.stringify(asked)}, "utf8").trim().split("\\n").length }]);
} else {
  const id = Number(/WHERE id = (\\d+)/.exec(sql)[1]);
  const answer = JSON.parse(readFileSync(${JSON.stringify(answers)}, "utf8"))[id - 1];
  reply([answer ? { done_at: "2026-12-01T15:01:41Z", worker_version: "v-" + answer.worker_tag, ...answer, result: JSON.stringify(answer.result) } : { done_at: null }]);
}
`,
  );
  writeFileSync(join(cronBin, "npx"), `#!/usr/bin/env bash\nexec node --no-warnings "${join(cronBin, "cron.mjs")}" "$@"\n`);
  chmodSync(join(cronBin, "npx"), 0o755);
  const five = (status) => Object.fromEntries(["sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos"].map((n) => [n, status]));
  // As run 46673012184 recorded it: the host outside the five names timed
  // out connecting, as it must with the internet switched off.
  const passed = (worker_tag) => ({ ok: 1, worker_tag, result: { ok: true, names: five({ status: 200 }), internet: { "example.com": { error: "ConnectTimeout: " } } } });
  const timedOut = (worker_tag) => ({ ok: 0, worker_tag, result: { ok: false, names: { ...five({ status: 200 }), "hub.cos": { error: "ConnectTimeout: " } }, internet: { "example.com": { error: "ConnectTimeout: " } } } });
  const broken = (worker_tag) => ({ ok: 0, worker_tag, result: { ok: false, names: { ...five({ status: 200 }), "vault.cos": { status: 500 } }, internet: { "example.com": { error: "ConnectTimeout: " } } } });
  const check = (line, workerTag, env = {}) => {
    writeFileSync(answers, JSON.stringify(line));
    rmSync(asked, { force: true });
    const done = spawnSync("node", [script, "check", "agent-v0.1.0-9", by, ...(workerTag ? [workerTag] : [])], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${cronBin}:${process.env.PATH}`, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, ...env },
    });
    return { ...done, asks: existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n").length : 0 };
  };
  const anyVersion = check([passed("shell-v0.1.0-65")]);
  if (anyVersion.status !== 0 || anyVersion.asks !== 1) fail(`a passed check naming no Worker version failed: ${anyVersion.stdout}${anyVersion.stderr}`);
  const sameVersion = check([passed("shell-v0.1.0-66")], "shell-v0.1.0-66");
  if (sameVersion.status !== 0 || sameVersion.asks !== 1) fail(`a check passed on the named Worker version failed: ${sameVersion.stdout}${sameVersion.stderr}`);
  const switched = check([passed("shell-v0.1.0-65"), broken("shell-v0.1.0-65"), passed("shell-v0.1.0-66")], "shell-v0.1.0-66");
  if (switched.status !== 0 || switched.asks !== 3) fail(`a check the old Worker version answered first did not pass on the new one: ${switched.stdout}${switched.stderr}`);
  if (!switched.stdout.includes("check 1: Worker version shell-v0.1.0-65 was still answering, not shell-v0.1.0-66, the release just deployed; asking again as check 2")) {
    fail(`the wait for the new Worker version was not logged: ${switched.stdout}`);
  }
  const retried = check([timedOut("shell-v0.1.0-66"), passed("shell-v0.1.0-66")], "shell-v0.1.0-66");
  if (retried.status !== 0 || retried.asks !== 2 || !retried.stdout.includes("check 1: it failed on a ConnectTimeout on Worker version shell-v0.1.0-66; asking again as check 2")) {
    fail(`a check a ConnectTimeout failed was not asked again: ${retried.stdout}${retried.stderr}`);
  }
  const failed = check([broken("shell-v0.1.0-66"), passed("shell-v0.1.0-66")], "shell-v0.1.0-66");
  if (failed.status === 0 || failed.asks !== 1 || !failed.stderr.includes("agent-images: check 1 of agent-v0.1.0-9: it failed on Worker version shell-v0.1.0-66")) {
    fail(`a check that really failed did not fail at once: ${failed.stdout}${failed.stderr}`);
  }
  const stuck = check([passed("shell-v0.1.0-65")], "shell-v0.1.0-66", { CHECK_TIMEOUT_S: "0" });
  if (stuck.status === 0 || !stuck.stderr.includes("the 0 s bound for checking agent-v0.1.0-9 ran out; the last answer, check 1: Worker version shell-v0.1.0-65 was still answering, not shell-v0.1.0-66")) {
    fail(`a check the new Worker version never took did not fail plainly: ${stuck.stdout}${stuck.stderr}`);
  }
  const unanswered = check([], "shell-v0.1.0-66", { CHECK_TIMEOUT_S: "0" });
  if (unanswered.status === 0 || !unanswered.stderr.includes("check 1 of agent-v0.1.0-9 was not answered within 0 s")) fail(`an unanswered check did not fail plainly: ${unanswered.stdout}${unanswered.stderr}`);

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

  // Forgetting, in the sandbox, on the same database, where new runs start
  // on agent-v0.1.0-4: refused for a tag new runs do not start on; every
  // other kept tag stays kept while an unfinished run uses one, and all of
  // them, a seam 2 tag among them, are retired once those runs have ended; a
  // second forget changes nothing.
  const forgetDb = new DatabaseSync(d1);
  forgetDb.exec(`INSERT INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES ('agent-v0.2.0-6', 'sha256:${"f".repeat(64)}', 2, 'prompts-v1', '${"a".repeat(40)}', '2026-11-29T06:00:00Z')`);
  forgetDb.exec("INSERT INTO agent_runs (run_id, user_id, type, image_tag, started_at) VALUES ('r-seam-2', 'u-1', 'proof', 'agent-v0.2.0-6', '2026-11-29T06:10:00Z')");
  forgetDb.close();
  const forget = (tag = "agent-v0.1.0-4") =>
    spawnSync("node", [script, "forget-others", tag], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${d1Bin}:${process.env.PATH}`, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, SHELL_CONFIG: "wrangler.sandbox.json", CHECK_TIMEOUT_S: "0" },
    });
  const notCurrent = forget("agent-v0.1.0-3");
  if (notCurrent.status === 0 || !notCurrent.stderr.includes("new runs do not start on agent-v0.1.0-3")) fail(`forget took a tag new runs do not start on: ${notCurrent.stdout}${notCurrent.stderr}`);
  const inUse = forget();
  if (inUse.status === 0 || !inUse.stderr.includes("r-parked (agent-v0.1.0-1), r-seam-2 (agent-v0.2.0-6)")) fail(`a tag an unfinished run uses was forgotten: ${inUse.stdout}${inUse.stderr}`);
  if (retiredRows() !== "agent-v0.1.0-2,agent-v0.1.0-5") fail(`forgetting while a run was unfinished retired ${retiredRows()}`);
  const endRuns = new DatabaseSync(d1);
  endRuns.exec("UPDATE agent_runs SET finished_at = '2026-11-29T06:20:00Z' WHERE run_id IN ('r-parked', 'r-seam-2')");
  endRuns.close();
  const forgot = forget();
  if (forgot.status !== 0 || JSON.parse(forgot.stdout.trim().split("\n").at(-1)).forgot.sort().join() !== "agent-v0.1.0-1,agent-v0.1.0-3,agent-v0.2.0-6") fail(`forget printed ${forgot.stdout}${forgot.stderr}`);
  if (retiredRows() !== "agent-v0.1.0-1,agent-v0.1.0-2,agent-v0.1.0-3,agent-v0.1.0-5,agent-v0.2.0-6") fail(`forget retired ${retiredRows()}`);
  const forgotAgain = forget();
  if (forgotAgain.status !== 0 || JSON.parse(forgotAgain.stdout.trim().split("\n").at(-1)).forgot.length !== 0) fail(`a second forget did something: ${forgotAgain.stdout}${forgotAgain.stderr}`);

  console.log("check-agent-images: 13 cases passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
