-- Which agent image tag each run uses, so the agent image's pipeline can see
-- that a tag is still in use (design-v3 2.4, 2.6; T22). A parked run resumes
-- on the tag it started on, so a tag is kept until no unfinished run uses it
-- (`node scripts/agent-images.mjs retire`). The pipeline reaches D1 and
-- nothing else, and a run's own record lives in its `Run` object, so the
-- object writes this row when the run begins and sets `finished_at` when it
-- finishes (src/objects/run.ts). A row whose run never finishes keeps its tag
-- kept: the safe side.
--
-- Expand only: a new table and its index, nothing changed or removed. The
-- previous Worker reads none of it, so it keeps working on this schema.

CREATE TABLE agent_runs (
  run_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id),
  type TEXT NOT NULL,                  -- the run type, as in the run's record
  image_tag TEXT NOT NULL,             -- the tag it started on, and resumes on
  started_at TEXT NOT NULL,            -- ISO 8601 UTC
  finished_at TEXT,                    -- ISO 8601 UTC; NULL while running or parked
  CHECK (finished_at IS NULL OR finished_at >= started_at)
);

-- The pipeline's one read: the tags unfinished runs use.
CREATE INDEX agent_runs_unfinished ON agent_runs (finished_at, image_tag);
