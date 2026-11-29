// Live checks of an image tag on the deployed Worker (migration 0018), the
// pipelines' proof that a release serves an image: the agent image's
// pipeline checks each new tag and each rollback target, and the shell's
// checks the current and the previous tag after every Worker deploy (so a
// Worker release is shown still serving the previous image).
//
//   runNextImageCheck(db, clock, checkImage, worker) -> CheckDone | undefined
//
// A pipeline asks by inserting a row (it can reach D1 with its deploy token,
// and nothing else: every app path is behind Cloudflare Access). The
// Worker's every-minute cron takes the oldest pending one, runs it in a
// check run of its own (a `Run` object with no user: every name answers its
// ping and nothing else), and writes what happened with the Worker version
// that ran it. The pipeline reads the row back.

import type { Run } from "../objects/run";
import type { ImageCheck } from "./container";

export interface WorkerVersion {
  id?: string;
  tag?: string;
}

export interface CheckDone {
  id: number;
  tag: string;
  ok: boolean;
}

// The check run's own view of the tag: its result, or the reason it could
// not be run (no container attached, the tag not in the image map...).
export type CheckImage = (checkId: number, tag: string) => Promise<ImageCheck>;

// Each check in a `Run` object of its own, named by the check, which holds no
// run (`Run.checkImage`, src/objects/run.ts).
export const checkInRunObject =
  (runs: DurableObjectNamespace<Run> | undefined): CheckImage =>
  async (checkId, tag) => {
    if (!runs) throw new Error("this Worker version has no Run objects to run a check in");
    return runs.getByName(`image-check-${checkId}`).checkImage(tag);
  };

export async function runNextImageCheck(db: D1Database, clock: () => Date, checkImage: CheckImage, worker: WorkerVersion): Promise<CheckDone | undefined> {
  const taken = await db
    .prepare(
      "UPDATE agent_image_checks SET started_at = ?1 WHERE id = (SELECT id FROM agent_image_checks WHERE started_at IS NULL ORDER BY id LIMIT 1) RETURNING id, tag",
    )
    .bind(clock().toISOString())
    .first<{ id: number; tag: string }>();
  if (!taken) return undefined;
  let ok = false;
  let result: unknown;
  try {
    const check = await checkImage(taken.id, taken.tag);
    ok = check.ok;
    result = check;
  } catch (e) {
    result = { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
  await db
    .prepare("UPDATE agent_image_checks SET done_at = ?, worker_version = ?, worker_tag = ?, ok = ?, result = ? WHERE id = ?")
    .bind(clock().toISOString(), worker.id ?? null, worker.tag ?? null, ok ? 1 : 0, JSON.stringify(result), taken.id)
    .run();
  return { id: taken.id, tag: taken.tag, ok };
}
