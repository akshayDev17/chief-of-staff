// The sandbox's end of runs on any image tag but the one new runs start on
// (src/agent/sandbox-runs.ts, ADR-019.5): each such run ends failed through
// Run.abandon, saying why; runs on the current tag are left alone; and the
// real app's cron never asks.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { endOtherImageRuns, SANDBOX_RUN_ENDED, type OtherImageRun } from "../src/agent/sandbox-runs";
import { HOST_READ_CRON } from "../src/crons";
import worker from "../src/index";
import { runObjectName } from "../src/objects/run";
import { addUser, at, refusal } from "./objects-fixture";

const USER = "0b6f3c1e-7a2d-4c8e-9f15-2d3e4a5b6c7d";
const OLD = "agent-v0.1.0-21";
const CURRENT = "agent-v0.1.0-24";

// The tag kept and new runs pointed at it, as a sandbox deploy does.
const point = (tag: string) =>
  env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES (?, ?, 1, 'prompts-v1', 'abc', '2026-11-29T00:00:00Z')").bind(tag, `sha256:${tag}`),
    env.DB.prepare("INSERT INTO agent_image_releases (tag, kind, at, by) VALUES (?, 'release', '2026-11-29T00:00:00Z', 'https://github.com/o/r/actions/runs/1')").bind(tag),
  ]);

const stubFor = (runId: string) => env.RUN.getByName(runObjectName(USER, runId));
const abandon = (run: OtherImageRun) => stubFor(run.runId).abandon(run, SANDBOX_RUN_ENDED);

// A run parked on an open ask_owner, on `tag`.
async function parkedOn(tag: string): Promise<string> {
  const runId = crypto.randomUUID();
  const stub = stubFor(runId);
  await stub.begin({ userId: USER, runId, type: "proof", imageTag: tag }, at(0));
  await stub.openWaitFor({ callId: "adk-q", invocationId: "inv-1", name: "ask_owner", args: { question: "Notice period?" } }, at(1));
  await stub.park(at(2));
  return runId;
}

const finishedAt = async (runId: string) => (await env.DB.prepare("SELECT finished_at FROM agent_runs WHERE run_id = ?").bind(runId).first<{ finished_at: string | null }>())?.finished_at;

beforeEach(() => addUser(USER));

describe("ending the runs on any tag but the sandbox's current one", () => {
  it("ends each parked run on another tag, failed, saying why, its wait ended and its tag freed; leaves the current tag's runs; a second sweep ends nothing", async () => {
    await point(OLD);
    await point(CURRENT);
    const old = await parkedOn(OLD);
    const unrecorded = await parkedOn("agent-v0.0.9-1");
    const current = await parkedOn(CURRENT);

    expect((await endOtherImageRuns(env.DB, abandon)).ended.sort()).toEqual([old, unrecorded].sort());

    for (const runId of [old, unrecorded]) {
      const stub = stubFor(runId);
      expect((await stub.record())?.state).toBe("failed");
      expect((await stub.moves()).map((m) => [m.from, m.to])).toEqual([[null, "running"], ["running", "parked"], ["parked", "failed"]]);
      expect(await stub.endedWhy()).toBe(SANDBOX_RUN_ENDED);
      expect((await stub.waits()).map((w) => [w.callId, w.state])).toEqual([["adk-q", "ended"]]);
      expect(await finishedAt(runId)).not.toBeNull();
    }
    expect((await stubFor(current).record())?.state).toBe("parked");
    expect(await stubFor(current).endedWhy()).toBeNull();
    expect(await finishedAt(current)).toBeNull();

    expect(await endOtherImageRuns(env.DB, abandon)).toEqual({ ended: [], failed: [] });
  });

  it("ends nothing before the first release", async () => {
    const runId = await parkedOn(OLD);
    expect(await endOtherImageRuns(env.DB, abandon)).toEqual({ ended: [], failed: [] });
    expect((await stubFor(runId).record())?.state).toBe("parked");
  });

  it("frees the tag of a run that already ended while its D1 row was left unfinished, without moving the run", async () => {
    await point(CURRENT);
    const runId = await parkedOn(OLD);
    const stub = stubFor(runId);
    await stub.resume(at(3));
    await stub.fail(at(4));
    await env.DB.prepare("UPDATE agent_runs SET finished_at = NULL WHERE run_id = ?").bind(runId).run();

    expect(await endOtherImageRuns(env.DB, abandon)).toEqual({ ended: [runId], failed: [] });
    expect((await stub.moves()).at(-1)).toMatchObject({ from: "running", to: "failed" });
    expect(await stub.endedWhy()).toBeNull();
    expect(await finishedAt(runId)).not.toBeNull();
  });

  it("is refused for another object's run, and with no reason", async () => {
    const runId = await parkedOn(OLD);
    expect(await refusal(stubFor(runId).abandon({ userId: USER, runId: crypto.randomUUID() }, SANDBOX_RUN_ENDED))).toContain("this Run object is named for");
    expect(await refusal(stubFor(runId).abandon({ userId: USER, runId }, ""))).toBe("an abandoned run says why");
    expect((await stubFor(runId).record())?.state).toBe("parked");
  });

  it("is never asked on the real app: its cron leaves such a run parked", async () => {
    await point(CURRENT);
    const runId = await parkedOn(OLD);
    const tick = { cron: HOST_READ_CRON, scheduledTime: Date.now(), noRetry: () => {} } as ScheduledController;
    await worker.scheduled(tick, { DB: env.DB, RUN: env.RUN } as never).catch(() => undefined);
    expect((await stubFor(runId).record())?.state).toBe("parked");
    expect(await finishedAt(runId)).toBeNull();
  });
});
