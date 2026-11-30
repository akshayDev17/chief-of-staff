-- The learning record across accounts (T26; design-v3 4.3; tier report B6):
-- counts and kinds only, never one user's content. Each user's own record,
-- with the pages' words, screenshots and exit addresses, stays in that
-- user's `Chief` (src/objects/linkedin.ts); this table holds no user id,
-- address, place or word. Each sitting adds its count and its pages by kind
-- when it ends, and each prompt or warning LinkedIn showed adds its kind
-- (`events:<kind>:<agent|sign_in>`), and its stop (`stops:<kind>`) when it
-- stopped LinkedIn work, on the UTC day it happened.
--
-- Expand only: a new table, nothing changed or removed. The previous Worker
-- reads none of it, so it keeps working on this schema.

CREATE TABLE linkedin_counts (
  day TEXT NOT NULL,                   -- YYYY-MM-DD, UTC
  what TEXT NOT NULL,                  -- sittings | pages:<kind> | events:<kind>:<during> | stops:<kind>
  count INTEGER NOT NULL CHECK (count >= 0),
  PRIMARY KEY (day, what)
);
