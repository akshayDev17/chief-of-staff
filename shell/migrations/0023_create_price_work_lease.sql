-- The lease on the price work that must not overlap (src/prices/lease.ts): a
-- refresh of the price snapshot and a batch of the background host read each
-- hold it while they run, so the every-minute Cron Trigger never starts a
-- second one on top of the first, however long the first takes.
--
-- Expand only: one new table, nothing changed or removed. The previous
-- Worker never reads it and keeps working on this schema.
CREATE TABLE price_work_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  expires_at TEXT NOT NULL -- ISO 8601 UTC; another run may take the lease once it has passed
);
