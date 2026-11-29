-- Addresses the app owns, each delivering to one user (T22). Cloudflare
-- Email Routing hands a message sent to one of them to the Worker's email
-- handler (src/mail/routed.ts), which gives it to that user's `Chief`; any
-- waiting run of that user that expects it wakes with it. No address here
-- appears on any application (design-v3 9.2, C13). No address or Email
-- Routing is set up in M3: the live email check is M6 step 10, by the route
-- T117 chooses for real job mail, which hands mail to the same point.
--
-- Expand only: a new table, nothing changed or removed. The previous Worker
-- reads none of it, so it keeps working on this schema.

CREATE TABLE app_mail_addresses (
  address TEXT PRIMARY KEY,            -- lowercase, as Email Routing's envelope `to` is matched
  user_id TEXT NOT NULL REFERENCES users (id),
  added_at TEXT NOT NULL               -- ISO 8601 UTC
);

CREATE INDEX app_mail_addresses_user ON app_mail_addresses (user_id);
