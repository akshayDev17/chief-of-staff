-- The rules each model's figure was worked out under, and the one lease every
-- price refresh takes (src/prices/refresh.ts, src/prices/host-reads.ts).
--
-- model_price_figures.rules: the FIGURE_RULES (src/prices/tiers.ts) of the
-- Worker that worked the figure out. A refresh carries a figure forward to
-- its new snapshot only when it was worked out under the current rules; one
-- under older rules is read again like a new model's, and until then stands
-- at its headline price, marked unread. Every row stored before this release
-- is at 1: the figure rules before T118 stored each figure's most output
-- (`max_output`, 0022_usage_honesty.sql), so all of them are read again. The
-- index lets the every-minute run ask whether the current snapshot holds any
-- figure under other rules without reading its figures.
--
-- price_refresh_lease: at most one row, held while a refresh (the daily one,
-- Refresh model list, or the every-minute run's after a release that changes
-- the figure rules) reads the price source and writes its snapshot, so two
-- refreshes never run at once and never both write one. A holder that stopped
-- without letting go loses it once `taken_at` is 15 minutes old, a Cron
-- Trigger's longest run.
--
-- Expand only: a new column with a default, its index and a new table,
-- nothing changed or removed, so the previous Worker keeps working on this
-- schema; the figures it writes are at 1, and so read again.

ALTER TABLE model_price_figures ADD COLUMN rules INTEGER NOT NULL DEFAULT 1;

CREATE INDEX model_price_figures_rules ON model_price_figures (snapshot_id, rules);

CREATE TABLE price_refresh_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,                -- a random ID for the refresh that holds it
  taken_at TEXT NOT NULL               -- ISO 8601 UTC
);
