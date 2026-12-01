// The image registry (migration 0018): which tag new runs start on, a rollback
// as a pointer back to the previous tag, and the live checks the pipelines ask
// the deployed Worker for.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runNextImageCheck } from "../src/agent/image-checks";
import { readCurrentImage, readImage } from "../src/agent/images";
import type { ImageCheck } from "../src/agent/container";
import worker from "../src/index";
import { HOST_READ_CRON } from "../src/crons";

const NOW = new Date("2026-11-29T10:00:00Z");
const clock = () => NOW;
const BY = "https://github.com/example/actions/runs/1";

async function push(tag: string, digest: string) {
  await env.DB.prepare("INSERT INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES (?, ?, 1, 'prompts-v1', 'abc', ?)").bind(tag, digest, NOW.toISOString()).run();
}
const point = (tag: string, kind: "release" | "rollback") =>
  env.DB.prepare("INSERT INTO agent_image_releases (tag, kind, at, by) VALUES (?, ?, ?, ?)").bind(tag, kind, NOW.toISOString(), BY).run();

describe("the current image", () => {
  it("is the newest release or rollback, and a rollback points back at the previous tag", async () => {
    expect(await readCurrentImage(env.DB)).toBeUndefined();
    await push("agent-v0.1.0-1", "sha256:aaa");
    await point("agent-v0.1.0-1", "release");
    await push("agent-v0.1.0-2", "sha256:bbb");
    await point("agent-v0.1.0-2", "release");
    expect((await readCurrentImage(env.DB))?.tag).toBe("agent-v0.1.0-2");
    await point("agent-v0.1.0-1", "rollback");
    expect(await readCurrentImage(env.DB)).toEqual({ tag: "agent-v0.1.0-1", digest: "sha256:aaa", seam: 1, prompts: "prompts-v1" });
    // The newer tag stays kept: a run that started on it resumes on it.
    expect((await readImage(env.DB, "agent-v0.1.0-2"))?.digest).toBe("sha256:bbb");
  });

  it("is never a retired tag", async () => {
    await push("agent-v0.1.0-1", "sha256:aaa");
    await point("agent-v0.1.0-1", "release");
    await env.DB.prepare("UPDATE agent_images SET retired_at = ? WHERE tag = 'agent-v0.1.0-1'").bind(NOW.toISOString()).run();
    expect(await readCurrentImage(env.DB)).toBeUndefined();
    expect(await readImage(env.DB, "agent-v0.1.0-1")).toBeUndefined();
  });
});

describe("a live image check", () => {
  const ask = (tag: string) => env.DB.prepare("INSERT INTO agent_image_checks (tag, requested_at, requested_by) VALUES (?, ?, ?)").bind(tag, NOW.toISOString(), BY).run();
  const rows = async () => (await env.DB.prepare("SELECT tag, started_at, done_at, worker_version, worker_tag, ok, result FROM agent_image_checks ORDER BY id").all()).results;
  const passed = (tag: string): ImageCheck => ({ tag, seam: 1, prompts: "prompts-v1", adk: "2.15.0", chrome: null, readyMs: 1500, ok: true, names: {}, internet: {} });

  it("runs the oldest pending one and records it with the Worker version that ran it", async () => {
    await ask("agent-v0.1.0-1");
    await ask("agent-v0.1.0-2");
    const done = await runNextImageCheck(env.DB, clock, async (_, tag) => passed(tag), { id: "ver-1", tag: "shell-v0.1.0-40" });
    expect(done).toEqual({ id: 1, tag: "agent-v0.1.0-1", ok: true });
    const [first, second] = await rows();
    expect(first).toMatchObject({ tag: "agent-v0.1.0-1", worker_version: "ver-1", worker_tag: "shell-v0.1.0-40", ok: 1, done_at: NOW.toISOString() });
    expect(JSON.parse(String(first!.result))).toMatchObject({ tag: "agent-v0.1.0-1", prompts: "prompts-v1" });
    expect(second).toMatchObject({ started_at: null, done_at: null });
  });

  it("is taken by the every-minute cron and run in a Run object of its own", async () => {
    await ask("agent-v0.1.0-1");
    const named: string[] = [];
    const RUN = {
      getByName: (name: string) => (named.push(name), { checkImage: async (tag: string) => passed(tag) }),
    } as unknown as DurableObjectNamespace;
    const tick = { cron: HOST_READ_CRON, scheduledTime: NOW.getTime(), noRetry: () => {} } as ScheduledController;
    await worker.scheduled(tick, { DB: env.DB, RUN, CF_VERSION_METADATA: { id: "ver-2", tag: "shell-v0.1.0-41", timestamp: "" } } as never);
    expect(named).toEqual(["image-check-1"]);
    expect((await rows())[0]).toMatchObject({ ok: 1, worker_version: "ver-2", worker_tag: "shell-v0.1.0-41" });

    // The real Run objects: a test Worker starts no container, so the check
    // fails, saying why, and the tick goes on.
    await ask("agent-v0.1.0-1");
    await worker.scheduled(tick, { DB: env.DB, RUN: env.RUN } as never);
    expect((await rows())[1]).toMatchObject({ ok: 0 });
    expect(String((await rows())[1]!.result)).toContain("this object has no container attached");
  });

  it("records why a check could not run, and does nothing when none is pending", async () => {
    expect(await runNextImageCheck(env.DB, clock, async () => passed("x"), {})).toBeUndefined();
    await ask("agent-v0.0.9-1");
    const done = await runNextImageCheck(env.DB, clock, async () => { throw new Error("image tag agent-v0.0.9-1 is not in this Worker version's image map"); }, { id: "ver-1" });
    expect(done).toMatchObject({ ok: false });
    expect(JSON.parse(String((await rows())[0]!.result))).toEqual({ error: "Error: image tag agent-v0.0.9-1 is not in this Worker version's image map" });
  });
});
