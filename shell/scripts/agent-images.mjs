#!/usr/bin/env node
// The release pipelines' reads and writes of the agent image tags on the
// deployed D1 (migration 0018; src/release/agent-images.ts). Needs
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID; run in shell/.
//
//   node scripts/agent-images.mjs release-config <out> [sandbox <tag>]
//       Writes the config a Worker release deploys: SHELL_CONFIG with every
//       kept tag in the agent container's image map. Refuses when a kept tag
//       speaks a seam this Worker does not (src/agent/accepted-seams.json).
//       Prints {"container": bool, "tags": [...]}. With `sandbox <tag>`,
//       refused unless SHELL_CONFIG is the sandbox's and <tag> is kept, the
//       map holds <tag> alone, and every other kept tag is printed under
//       "leftOut" (ADR-019.5): once new runs point at <tag>, the deployed
//       Worker ends the runs on any other tag (src/agent/sandbox-runs.ts),
//       and forget-others then forgets those tags.
//   node scripts/agent-images.mjs record <tag> <digest> <seam> <prompts> <commit> <run url>
//       Records a pushed image as kept. Refuses a seam this Worker does not
//       speak. Recording the same image again (a re-run) changes nothing; a
//       different image under a kept tag is refused.
//   node scripts/agent-images.mjs repository
//       Prints the registry repository the agent container's images are
//       pushed to (imageRepository): chief-of-staff-agent, or the sandbox's
//       chief-of-staff-sandbox-agent.
//   node scripts/agent-images.mjs point <tag> release|rollback <run url>
//       Points new runs at a kept tag.
//   node scripts/agent-images.mjs current | previous
//       Prints the tag new runs start on, or the release before it, rollbacks
//       left out (previousRelease): a rollback's target. Empty when none.
//   node scripts/agent-images.mjs check <tag> <run url> [worker tag]
//       Asks the deployed Worker to check the tag live (its every-minute cron
//       runs it, src/agent/image-checks.ts) and waits for the answer. Given a
//       Worker version tag, an answer from another version is asked again,
//       as is a check a ConnectTimeout failed (readLiveCheck, ADR-017.2),
//       each logged. All of it within CHECK_TIMEOUT_S (default 300) seconds.
//       Exits 1 unless it passed on that version; at once on any other
//       failure; and, when the bound runs out, naming the last answer.
//   node scripts/agent-images.mjs retire
//       Retires every kept tag that is neither the current one, nor the
//       previous one, nor used by an unfinished run (agent_runs, migration
//       0021; tagsToRetire). Prints {"retired": [...], "inUse": {tag: runs}}.
//       The next Worker release leaves them out of its image map.
//   node scripts/agent-images.mjs forget-others <tag>
//       The sandbox only (refused unless SHELL_CONFIG is the sandbox's and
//       new runs point at <tag>): waits, at most CHECK_TIMEOUT_S (default
//       300) seconds, until no unfinished run uses a kept tag other than
//       <tag> (the deployed Worker's every-minute cron ends them), then
//       retires every kept tag but <tag>. Prints {"forgot": [...]}. Exits 1,
//       retiring nothing, while a run still uses one.
//
// `wrangler d1 execute` takes no bound parameters, so every value written
// into SQL is first checked against its exact form.
//
// The deployment it works on is the one SHELL_CONFIG names: wrangler.jsonc
// (the real app) when unset, or the sandbox's wrangler.sandbox.json
// (scripts/sandbox-config.mjs). Its D1 database (binding DB) and its agent
// container come from that file.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { experimental_readRawConfig } from "wrangler";
import { agentContainer, imageRepository, isImageTag, isRunUrl, previousRelease, readLiveCheck, releaseConfig, seamsRefused, tagsToRetire } from "../src/release/agent-images.ts";
import { SANDBOX_CONTAINER } from "../src/release/sandbox-config.ts";

const fail = (message) => {
  console.error(`agent-images: ${message}`);
  process.exit(1);
};
const need = (ok, what) => ok || fail(what);

const CONFIG = process.env.SHELL_CONFIG || "wrangler.jsonc";
const { rawConfig } = experimental_readRawConfig({ config: CONFIG });
const DATABASE = (rawConfig.d1_databases ?? []).find((d) => d.binding === "DB")?.database_name;
need(DATABASE, `${CONFIG} has no D1 database bound as DB`);
const accepted = JSON.parse(readFileSync(new URL("../src/agent/accepted-seams.json", import.meta.url), "utf8"));
const wrangler = (args) => execFileSync("npx", ["wrangler", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const query = (sql) => JSON.parse(wrangler(["d1", "execute", DATABASE, "--config", CONFIG, "--remote", "--json", "--command", sql])).at(-1).results;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The one bound on every wait here: a live check's, asking again included,
// and forget-others'.
const CHECK_TIMEOUT_S = Number(process.env.CHECK_TIMEOUT_S ?? 300);

const keptImages = () => query("SELECT tag, digest, seam FROM agent_images WHERE retired_at IS NULL ORDER BY pushed_at, tag");
const releases = () => query("SELECT tag, kind FROM agent_image_releases ORDER BY id DESC");
// The sandbox's config is the one whose agent container is the sandbox's own
// (scripts/sandbox-config.mjs refuses any other there); the real app's is
// `agent`.
const sandboxOnly = (command) => need(agentContainer(rawConfig) === SANDBOX_CONTAINER, `${command} is the sandbox's only, and ${CONFIG} is not the sandbox's config`);
const otherKeptTags = (tag) =>
  keptImages()
    .map((k) => k.tag)
    .filter((t) => t !== tag)
    .map((t) => (need(isImageTag(t), `agent_images holds a row that is no image tag: ${t}`), t));

const commands = {
  "release-config": (out, mode, own) => {
    need(out, "release-config needs the file to write");
    need(mode === undefined || mode === "sandbox", `not sandbox: ${mode}`);
    if (mode === "sandbox") {
      sandboxOnly("release-config sandbox");
      need(isImageTag(own), `not an image tag: ${own}`);
    }
    const all = keptImages();
    let kept = all;
    if (mode === "sandbox") {
      kept = all.filter((k) => k.tag === own);
      need(kept.length === 1, `${own} is not a kept tag: record it first`);
    } else {
      const refused = seamsRefused(all, accepted);
      need(!refused.length, `this Worker speaks seams ${accepted.join(", ")}, but kept tags speak others: ${refused.map((k) => `${k.tag} (seam ${k.seam})`).join(", ")}`);
    }
    const leftOut = all.filter((k) => !kept.includes(k)).map((k) => k.tag);
    const config = releaseConfig(rawConfig, kept, process.env.CLOUDFLARE_ACCOUNT_ID ?? "");
    writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`);
    const container = agentContainer(config) !== undefined;
    console.log(JSON.stringify({ container, tags: container ? kept.map((k) => k.tag) : [], ...(leftOut.length ? { leftOut } : {}) }));
  },

  record: (tag, digest, seam, prompts, commit, by) => {
    need(isImageTag(tag), `not an image tag: ${tag}`);
    need(/^sha256:[0-9a-f]{64}$/.test(digest), `not a digest: ${digest}`);
    need(accepted.includes(Number(seam)), `the image speaks seam ${seam}; this Worker speaks ${accepted.join(", ")}: release the Worker that speaks it first`);
    need(/^prompts-v\d+$/.test(prompts), `not a prompt label: ${prompts}`);
    need(/^[0-9a-f]{40}$/.test(commit), `not a commit: ${commit}`);
    need(isRunUrl(by), `not a pipeline run: ${by}`);
    query(
      `INSERT INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES ('${tag}', '${digest}', ${Number(seam)}, '${prompts}', '${commit}', '${new Date().toISOString()}') ON CONFLICT(tag) DO NOTHING`,
    );
    const [row] = query(`SELECT digest, seam, prompts FROM agent_images WHERE tag = '${tag}'`);
    need(row?.digest === digest && row.seam === Number(seam) && row.prompts === prompts, `${tag} is already kept as another image: ${JSON.stringify(row)}`);
    console.log(`recorded ${tag} (${digest}) as kept`);
  },

  point: (tag, kind, by) => {
    need(isImageTag(tag), `not an image tag: ${tag}`);
    need(kind === "release" || kind === "rollback", `not release or rollback: ${kind}`);
    need(isRunUrl(by), `not a pipeline run: ${by}`);
    need(keptImages().some((k) => k.tag === tag), `${tag} is not a kept tag`);
    query(`INSERT INTO agent_image_releases (tag, kind, at, by) VALUES ('${tag}', '${kind}', '${new Date().toISOString()}', '${by}')`);
    console.log(`new runs now start on ${tag} (${kind})`);
  },

  repository: () => {
    const container = agentContainer(rawConfig);
    need(container, `${CONFIG} declares no container for Run`);
    console.log(imageRepository(container));
  },

  current: () => console.log(releases()[0]?.tag ?? ""),

  previous: () => console.log(previousRelease(releases()) ?? ""),

  check: async (tag, by, workerTag) => {
    need(isImageTag(tag), `not an image tag: ${tag}`);
    need(isRunUrl(by), `not a pipeline run: ${by}`);
    const ask = () => Number(query(`INSERT INTO agent_image_checks (tag, requested_at, requested_by) VALUES ('${tag}', '${new Date().toISOString()}', '${by}') RETURNING id`)[0].id);
    const deadline = Date.now() + CHECK_TIMEOUT_S * 1000;
    let id = ask();
    let lastWhy;
    let waitLogged;
    for (;;) {
      const [row] = query(`SELECT done_at, ok, worker_version, worker_tag, result FROM agent_image_checks WHERE id = ${id}`);
      const reading = readLiveCheck(row, workerTag);
      if (reading.next !== "wait") {
        console.log(JSON.stringify({ check: id, tag, ok: row.ok === 1, worker_version: row.worker_version, worker_tag: row.worker_tag, result: JSON.parse(row.result) }, null, 2));
      }
      if (reading.next === "pass" || reading.next === "fail") {
        if (process.env.GITHUB_STEP_SUMMARY) {
          writeFileSync(process.env.GITHUB_STEP_SUMMARY, `Live check ${id} of \`${tag}\` on Worker version \`${row.worker_version}\` (\`${row.worker_tag}\`): ${reading.next === "pass" ? "passed" : "FAILED"}\n\n`, { flag: "a" });
        }
        need(reading.next === "pass", `check ${id} of ${tag}: ${reading.why}`);
        return;
      }
      if (reading.next === "ask-again") lastWhy = `check ${id}: ${reading.why}`;
      if (Date.now() >= deadline) {
        fail(
          lastWhy
            ? `the ${CHECK_TIMEOUT_S} s bound for checking ${tag} ran out; the last answer, ${lastWhy}${reading.next === "wait" ? `; check ${id} was not answered` : ""}`
            : `check ${id} of ${tag} was not answered within ${CHECK_TIMEOUT_S} s: is the Worker's every-minute cron running?`,
        );
      }
      const left = `at most ${Math.ceil((deadline - Date.now()) / 1000)} s more`;
      if (reading.next === "ask-again") {
        id = ask();
        console.log(`agent-images: ${lastWhy}; asking again as check ${id}, for ${left}`);
      } else {
        if (waitLogged !== id) console.log(`agent-images: check ${id} of ${tag} is not answered yet; waiting, for ${left}`);
        waitLogged = id;
        await sleep(10_000);
      }
    }
  },

  retire: () => {
    const used = query("SELECT image_tag, COUNT(*) AS runs FROM agent_runs WHERE finished_at IS NULL GROUP BY image_tag");
    const inUse = Object.fromEntries(used.map((r) => [r.image_tag, Number(r.runs)]));
    const retired = tagsToRetire(keptImages(), releases(), new Set(Object.keys(inUse)));
    for (const tag of retired) {
      need(isImageTag(tag), `agent_images holds a row that is no image tag: ${tag}`);
      query(`UPDATE agent_images SET retired_at = '${new Date().toISOString()}' WHERE tag = '${tag}' AND retired_at IS NULL`);
    }
    console.log(JSON.stringify({ retired, inUse }));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const line = retired.length ? `Retired ${retired.map((t) => `\`${t}\``).join(", ")}: no unfinished run uses them.` : "No tag retired.";
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`, { flag: "a" });
    }
  },

  "forget-others": async (own) => {
    sandboxOnly("forget-others");
    need(isImageTag(own), `not an image tag: ${own}`);
    need(releases()[0]?.tag === own, `new runs do not start on ${own}: point them at it first`);
    const deadline = Date.now() + CHECK_TIMEOUT_S * 1000;
    let tags = otherKeptTags(own);
    while (tags.length) {
      const used = query(`SELECT image_tag, run_id FROM agent_runs WHERE finished_at IS NULL AND image_tag IN (${tags.map((t) => `'${t}'`).join(", ")}) ORDER BY image_tag, run_id`);
      if (!used.length) break;
      if (Date.now() >= deadline) {
        fail(`runs still use other kept tags, so none was forgotten: ${used.map((r) => `${r.run_id} (${r.image_tag})`).join(", ")}; the sandbox Worker's every-minute cron ends them (src/agent/sandbox-runs.ts)`);
      }
      await sleep(10_000);
      tags = otherKeptTags(own);
    }
    const at = new Date().toISOString();
    for (const tag of tags) query(`UPDATE agent_images SET retired_at = '${at}' WHERE tag = '${tag}' AND retired_at IS NULL`);
    console.log(JSON.stringify({ forgot: tags }));
    if (process.env.GITHUB_STEP_SUMMARY && tags.length) {
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, `Forgot ${tags.map((t) => `\`${t}\``).join(", ")} as kept: the sandbox keeps only its own image, and the runs on them were ended.\n\n`, { flag: "a" });
    }
  },
};

const [command, ...args] = process.argv.slice(2);
if (!commands[command]) fail(`no such command: ${command}; one of ${Object.keys(commands).join(", ")}`);
try {
  await commands[command](...args);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
