#!/usr/bin/env node
// `make release-deploy-check` (part of `make test`): runs scripts/agent-images.mjs
// for real with a stand-in `npx` that answers `wrangler d1 execute` from a
// canned table, and checks that a release's config carries every kept tag in
// the agent image map, that a kept tag in a seam this Worker does not speak
// stops the release, that an image in such a seam is never recorded, that
// recording the same image again passes and another under its tag does not,
// and that a live check passes for a release only on its own Worker version.
// No account is touched.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const rows = join(dir, "rows.json");
  // The stand-in npx: `wrangler d1 execute ... --command <sql>` answers with
  // rows.json and logs the SQL; nothing else is expected.
  writeFileSync(
    join(dir, "npx"),
    `#!/usr/bin/env bash\nfor a in "$@"; do last="$a"; done\nprintf '%s\\n' "$last" >> "${sqlLog}"\nprintf '[{"results": %s, "success": true}]' "$(cat "${rows}")"\n`,
  );
  chmodSync(join(dir, "npx"), 0o755);
  // A config as wrangler.jsonc will be once the agent container is declared.
  writeFileSync(join(dir, "wrangler.jsonc"), `// test\n{ "name": "x", "main": "src/index.ts", "containers": [{ "name": "agent", "scheduling_policy": "durable_object" }] }\n`);
  const run = (args, kept) => {
    writeFileSync(rows, JSON.stringify(kept));
    rmSync(sqlLog, { force: true });
    return spawnSync("node", [script, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
    });
  };

  const kept = [row("agent-v0.1.0-1", "a", 1), row("agent-v0.1.0-2", "b", 1)];
  const done = run(["release-config", "wrangler.release.json"], kept);
  if (done.status !== 0) fail(`release-config failed: ${done.stderr}`);
  if (JSON.parse(done.stdout.trim().split("\n").at(-1)).tags.join() !== "agent-v0.1.0-1,agent-v0.1.0-2") fail(`release-config printed ${done.stdout}`);
  const config = JSON.parse(readFileSync(join(dir, "wrangler.release.json"), "utf8"));
  const images = config.containers[0].images;
  if (Object.keys(images).join() !== "agent-v0.1.0-1,agent-v0.1.0-2") fail(`the map holds ${Object.keys(images)}`);
  if (images["agent-v0.1.0-1"].image !== `registry.cloudflare.com/${ACCOUNT}/chief-of-staff-agent@sha256:${"a".repeat(64)}`) fail(`the map pins ${images["agent-v0.1.0-1"].image}`);

  rmSync(join(dir, "wrangler.release.json"));
  const refused = run(["release-config", "wrangler.release.json"], [...kept, row("agent-v0.2.0-3", "c", 2)]);
  if (refused.status === 0 || !refused.stderr.includes("agent-v0.2.0-3 (seam 2)")) fail(`a kept tag in seam 2 did not stop the release: ${refused.stderr}`);
  if (existsSync(join(dir, "wrangler.release.json"))) fail("it wrote a release config anyway");

  const by = "https://github.com/owner/chief-of-staff/actions/runs/1";
  const unspoken = run(["record", "agent-v0.2.0-3", `sha256:${"c".repeat(64)}`, "2", "prompts-v1", "a".repeat(40), by], []);
  if (unspoken.status === 0 || !unspoken.stderr.includes("release the Worker that speaks it first")) fail(`an image in seam 2 was recorded: ${unspoken.stderr}`);
  if (existsSync(sqlLog)) fail("it ran SQL for an image it refused");

  // A re-run records the same image again: nothing changes, and it passes.
  // A different image under a kept tag is refused.
  const image = ["agent-v0.1.0-1", `sha256:${"a".repeat(64)}`, "1", "prompts-v1", "a".repeat(40), by];
  const same = run(["record", ...image], [{ digest: `sha256:${"a".repeat(64)}`, seam: 1, prompts: "prompts-v1" }]);
  if (same.status !== 0) fail(`recording the same image again failed: ${same.stderr}`);
  const other = run(["record", ...image], [{ digest: `sha256:${"b".repeat(64)}`, seam: 1, prompts: "prompts-v1" }]);
  if (other.status === 0 || !other.stderr.includes("agent-v0.1.0-1 is already kept as another image")) fail(`another image under a kept tag was recorded: ${other.stderr}`);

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

  console.log("check-agent-images: 5 cases passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
