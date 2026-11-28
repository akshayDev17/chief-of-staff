-- The agent image's release unit (design-v3 2.4, 2.6, ADR-017): every image
-- tag the shell may start, which one new runs start on, and each live check
-- of a tag on the deployed Worker. Written only by the agent image's
-- pipeline (.github/workflows/release-agent.yml) and, for checks, by the
-- Worker's own check runs; nothing here belongs to a user.
--
-- Expand only: three new tables, nothing changed or removed. The previous
-- Worker reads none of them, so it keeps working on this schema.

-- Each pushed image. A kept tag (retired_at NULL) is in every Worker
-- release's image map (scripts/agent-images.mjs release-config), so a
-- Worker release always still starts the previous image, and any tag a
-- parked run started on (T22 retires a tag once no parked run uses it).
CREATE TABLE agent_images (
  tag TEXT PRIMARY KEY,                -- e.g. agent-v0.1.0-12: its registry tag, and its key in the image map
  digest TEXT NOT NULL UNIQUE,         -- sha256:<hex>, the registry digest the map pins
  seam INTEGER NOT NULL,               -- the seam version the image speaks
  prompts TEXT NOT NULL,               -- its prompt set's label, e.g. prompts-v1
  commit_sha TEXT NOT NULL,            -- the commit it was built from
  pushed_at TEXT NOT NULL,             -- ISO 8601 UTC
  retired_at TEXT                      -- ISO 8601 UTC; NULL while kept
);

-- Each time new runs were pointed at a tag: a release of a new tag, or a
-- rollback to an earlier one. The newest row names the current tag.
CREATE TABLE agent_image_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tag TEXT NOT NULL REFERENCES agent_images (tag),
  kind TEXT NOT NULL CHECK (kind IN ('release', 'rollback')),
  at TEXT NOT NULL,                    -- ISO 8601 UTC
  by TEXT NOT NULL                     -- the pipeline run that made it, as its URL
);

-- A live check of one tag, asked for by a pipeline and run by the Worker's
-- every-minute cron in a check run of its own: the deployed Worker version
-- starts a container on the tag, sees all five names answer and nothing
-- outside them, and stops it (src/agent/image-checks.ts).
CREATE TABLE agent_image_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tag TEXT NOT NULL,
  requested_at TEXT NOT NULL,          -- ISO 8601 UTC
  requested_by TEXT NOT NULL,          -- the pipeline run, as its URL
  started_at TEXT,
  done_at TEXT,
  worker_version TEXT,                 -- the Worker version id that ran it
  worker_tag TEXT,                     -- that version's tag, e.g. shell-v0.1.0-40
  ok INTEGER,                          -- 1 passed, 0 failed
  result TEXT                          -- JSON: what the image said, or why it could not
);

-- The cron's one read each minute: the oldest check not yet started.
CREATE INDEX agent_image_checks_pending ON agent_image_checks (started_at, id);
