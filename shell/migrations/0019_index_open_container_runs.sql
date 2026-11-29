-- The container runs still open (design-v3 11.5, T23). The every-minute cron
-- lists them so each one's `Run` object can end a row its step left open
-- (src/meter/container-runs.ts endStrandedContainerRuns). A partial index
-- holds only the open rows, so that read touches those few rows every
-- minute, not the whole table.
--
-- Expand only: one new index, nothing changed or removed. The previous
-- Worker writes no container_runs rows, so it keeps working on this schema.

CREATE INDEX container_runs_open ON container_runs (id) WHERE ended_at IS NULL;
