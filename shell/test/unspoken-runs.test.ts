// The sandbox's end of runs on a kept tag its Worker does not speak
// (src/agent/unspoken-runs.ts, ADR-019.5): each such run ends failed through
// Run.abandon, saying why; others are left alone; and the real app's cron
// never asks.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { endUnspokenRuns, UNSPOKEN_RUN_ENDED, type UnspokenRun } from "../src/agent/unspoken-runs";
import { HOST_READ_CRON } from "../src/crons";
import worker from "../src/index";
import { runObjectName } from "../src/objects/run";
import { addUser, at, refusal } from "./objects-fixture";

const USER = "0b6f3c1e-7a2d-4c8e-9f15-2d3e4a5b6c7d";
const SEAM_1 = "agent-v0.1.0-1";
const SEAM_2 = "agent-v0.1.0-2";

const keep = (tag: string, seam: number) =>
  env.DB.prepare("INSERT OR IGNORE INTO agent_images (tag, digest, seam, prompts, commit_sha, pushed_at) VALUES (?, ?, ?, 'prompts-v1', 'abc', '2026-11-29T00:00:00Z')")
    .bind(tag, `sha256:${tag}`, seam)
    .run();

const stubFor = (runId: string) => env.RUN.getByName(runObjectName(USER, runId));
const abandon = (run: UnspokenRun) => stubFor(run.runId).abandon(run, UNSPOKEN_RUN_ENDED);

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

beforeEach(async () => {
  await addUser(USER);
  await keep(SEAM_1, 1);
  await keep(SEAM_2, 2);
});

describe("ending the runs on a tag the sandbox's Worker does not speak", () => {
  it("ends each parked run on such a tag, failed, saying why, its wait ended and its tag freed; leaves the others; a second sweep ends nothing", async () => {
    const unspoken = await parkedOn(SEAM_2);
    const spoken = await parkedOn(SEAM_1);
    const unknown = await parkedOn("agent-v0.0.9-1");

    expect(await endUnspokenRuns(env.DB, [1], abandon)).toEqual({ ended: [unspoken], failed: [] });

    const stub = stubFor(unspoken);
    expect((await stub.record())?.state).toBe("failed");
    expect((await stub.moves()).map((m) => [m.from, m.to])).toEqual([[null, "running"], ["running", "parked"], ["parked", "failed"]]);
    expect(await stub.endedWhy()).toBe(UNSPOKEN_RUN_ENDED);
    expect((await stub.waits()).map((w) => [w.callId, w.state])).toEqual([["adk-q", "ended"]]);
    expect(await finishedAt(unspoken)).not.toBeNull();

    for (const runId of [spoken, unknown]) {
      expect((await stubFor(runId).record())?.state).toBe("parked");
      expect(await stubFor(runId).endedWhy()).toBeNull();
      expect(await finishedAt(runId)).toBeNull();
    }

    expect(await endUnspokenRuns(env.DB, [1], abandon)).toEqual({ ended: [], failed: [] });
    expect(await endUnspokenRuns(env.DB, [1, 2], abandon)).toEqual({ ended: [], failed: [] });
  });

  it("frees the tag of a run that already ended while its D1 row was left unfinished, without moving the run", async () => {
    const runId = await parkedOn(SEAM_2);
    const stub = stubFor(runId);
    await stub.resume(at(3));
    await stub.fail(at(4));
    await env.DB.prepare("UPDATE agent_runs SET finished_at = NULL WHERE run_id = ?").bind(runId).run();

    expect(await endUnspokenRuns(env.DB, [1], abandon)).toEqual({ ended: [runId], failed: [] });
    expect((await stub.moves()).at(-1)).toMatchObject({ from: "running", to: "failed" });
    expect(await stub.endedWhy()).toBeNull();
    expect(await finishedAt(runId)).not.toBeNull();
  });

  it("is refused for another object's run, and with no reason", async () => {
    const runId = await parkedOn(SEAM_2);
    expect(await refusal(stubFor(runId).abandon({ userId: USER, runId: crypto.randomUUID() }, UNSPOKEN_RUN_ENDED))).toContain("this Run object is named for");
    expect(await refusal(stubFor(runId).abandon({ userId: USER, runId }, ""))).toBe("an abandoned run says why");
    expect((await stubFor(runId).record())?.state).toBe("parked");
  });

  it("is never asked on the real app: its cron leaves such a run parked", async () => {
    const runId = await parkedOn(SEAM_2);
    const tick = { cron: HOST_READ_CRON, scheduledTime: Date.now(), noRetry: () => {} } as ScheduledController;
    await worker.scheduled(tick, { DB: env.DB, RUN: env.RUN } as never).catch(() => undefined);
    expect((await stubFor(runId).record())?.state).toBe("parked");
    expect(await finishedAt(runId)).toBeNull();
  });
});
