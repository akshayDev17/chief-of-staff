// The sandbox only (ADR-019.5; README "The sandbox"): ends each unfinished
// run on any image tag but the one new runs start on.
//
//   endOtherImageRuns(db, abandon) -> { ended, failed }
//
// The real app deploys every Worker release with every kept tag in its
// image map, so a parked run there always resumes on the tag it started on
// (ADR-017). The sandbox deploys whichever branch was run last, and its runs
// are walk runs, so each sandbox deploy keeps only its own image: its
// Worker's image map holds that one tag (scripts/agent-images.mjs
// release-config <out> sandbox <tag>), and once new runs point at it, this,
// on the Worker's every-minute cron, ends every run on any other tag, saying
// why on each run. Then the sandbox pipeline forgets every other kept tag
// (`node scripts/agent-images.mjs forget-others <tag>`).
//
// Before the first release there is no current tag, and nothing is ended.

export const SANDBOX_RUN_ENDED = "Ended: the sandbox was redeployed with an agent that can't continue this run";

// The most runs one tick ends; the rest wait for the next minute.
const PER_TICK = 50;

export interface OtherImageRun {
  userId: string;
  runId: string;
}

export interface OtherImageRunsEnded {
  ended: string[];
  failed: Array<{ runId: string; error: string }>;
}

export async function endOtherImageRuns(db: D1Database, abandon: (run: OtherImageRun) => Promise<unknown>): Promise<OtherImageRunsEnded> {
  const { results } = await db
    .prepare(
      `SELECT user_id, run_id FROM agent_runs
       WHERE finished_at IS NULL AND image_tag <> (SELECT tag FROM agent_image_releases ORDER BY id DESC LIMIT 1)
       ORDER BY started_at, run_id LIMIT ${PER_TICK}`,
    )
    .all<{ user_id: string; run_id: string }>();
  const done: OtherImageRunsEnded = { ended: [], failed: [] };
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
