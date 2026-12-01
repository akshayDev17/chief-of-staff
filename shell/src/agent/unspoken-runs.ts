// The sandbox only (ADR-019.5; README "The sandbox"): ends each unfinished
// run on a kept image tag whose seam this Worker does not speak.
//
//   endUnspokenRuns(db, accepted, abandon) -> { ended, failed }
//
// The real app never deploys a Worker that does not speak every kept tag's
// seam (scripts/agent-images.mjs release-config refuses it, ADR-017), so a
// parked run there always resumes on the tag it started on. The sandbox
// deploys whichever branch was run last, and its runs are walk runs, so a
// branch whose Worker speaks fewer seams is deployed anyway: its release
// config leaves those tags out of the image map, and this, on the Worker's
// every-minute cron, ends the runs that use them, saying why on each run.
// Once none is left the sandbox pipeline forgets those tags as kept
// (`node scripts/agent-images.mjs forget-unspoken`).
//
// A tag with no agent_images row is left alone: its seam is unknown.

export const UNSPOKEN_RUN_ENDED = "Ended: the sandbox was redeployed with an agent that can't continue this run";

// The most runs one tick ends; the rest wait for the next minute.
const PER_TICK = 50;

export interface UnspokenRun {
  userId: string;
  runId: string;
}

export interface UnspokenRunsEnded {
  ended: string[];
  failed: Array<{ runId: string; error: string }>;
}

export async function endUnspokenRuns(db: D1Database, accepted: readonly number[], abandon: (run: UnspokenRun) => Promise<unknown>): Promise<UnspokenRunsEnded> {
  const seams = accepted.filter((s) => Number.isInteger(s));
  const { results } = await db
    .prepare(
      `SELECT r.user_id, r.run_id FROM agent_runs r JOIN agent_images i ON i.tag = r.image_tag
       WHERE r.finished_at IS NULL AND i.seam NOT IN (${seams.map(() => "?").join(", ")})
       ORDER BY r.started_at, r.run_id LIMIT ${PER_TICK}`,
    )
    .bind(...seams)
    .all<{ user_id: string; run_id: string }>();
  const done: UnspokenRunsEnded = { ended: [], failed: [] };
  for (const r of results) {
    try {
      await abandon({ userId: r.user_id, runId: r.run_id });
      done.ended.push(r.run_id);
    } catch (e) {
      done.failed.push({ runId: r.run_id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return done;
}
