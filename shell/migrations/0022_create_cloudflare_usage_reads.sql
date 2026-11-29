-- Cloudflare's own Containers usage for the month, as last read from its
-- GraphQL Analytics API (design-v3 11.5; src/meter/cloudflare-usage.ts), so
-- Admin · Users can set it beside the owner-cost meter's total without
-- calling the API on every view. One row per UTC month, refreshed at most
-- every ten minutes while the page is viewed. A failed read keeps the last
-- good figures and records only a short failure code: never the token, and
-- never anything Cloudflare's answer said.
--
-- Expand only: a new table, nothing changed or removed. The previous Worker
-- reads none of it, so it keeps working on this schema.

CREATE TABLE cloudflare_usage_reads (
  month TEXT PRIMARY KEY,              -- YYYY-MM, UTC
  tried_at TEXT NOT NULL,              -- ISO 8601 UTC: the last read tried
  failure TEXT,                        -- that read's failure code; NULL when it succeeded
  read_at TEXT,                        -- ISO 8601 UTC: the last read that succeeded; NULL until one does
  through_day TEXT,                    -- YYYY-MM-DD, the last UTC day that read covered
  memory_byte_seconds REAL,            -- Cloudflare's allocatedMemory, summed over the month
  cpu_seconds REAL,                    -- Cloudflare's cpuTimeSec, summed over the month
  disk_byte_seconds REAL,              -- Cloudflare's allocatedDisk, summed over the month
  CHECK ((read_at IS NULL) = (through_day IS NULL)),
  CHECK (read_at IS NULL OR (memory_byte_seconds IS NOT NULL AND cpu_seconds IS NOT NULL AND disk_byte_seconds IS NOT NULL))
);
