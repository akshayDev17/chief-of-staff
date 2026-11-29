-- Usage honesty (T118, design-v3 1.7): what the ledger read from each reply,
-- and each call checked against OpenRouter's own record of it.
--
-- `reasoning_tokens`: the reply's reasoning tokens
-- (`completion_tokens_details.reasoning_tokens`), part of `output_tokens`,
-- not a sixth count. `streamed`: the call was a streamed one. `usage_source`:
-- where the row's tokens and cost came from: 'reply', the reply's own usage
-- (a streamed reply's last chunk); 'generation', OpenRouter's record of the
-- call (`GET /api/v1/generation`), when the reply carried no usage; 'none',
-- the reply carried no usage and that record has not been read yet, so the
-- tokens are the plug-in's upper bound and the cost is at list price
-- (`cost_source` 'list_price'), never $0. NULL: written before this release,
-- from the reply. `output_unbounded`: 1 on a 'none' row whose request set no
-- output cap and whose model has neither a most output for every host nor a
-- context window listed, so its output is only what
-- the reply carried, an estimate that may be below what OpenRouter bills;
-- Models › Usage flags it as not bounded.
--
-- model_price_figures.max_output: the largest `max_completion_tokens` over
-- every one of the model's hosts on OpenRouter (its endpoints list), NULL
-- when the hosts were not read or any host lists none. With the model's
-- context window, the bound on the output of a call whose reply carried no
-- usage and whose request set no cap.
--
-- model_call_checks: one row for each call that has OpenRouter's generation
-- ID, written with the call's ledger row (a streamed call's as its stream
-- began, or at its end when only the stream carried the ID), then completed
-- by the check (src/proxy/checks.ts) from OpenRouter's record of the call.
--
-- Expand only: new columns with defaults and a new table with its index,
-- nothing changed or removed, so the previous Worker keeps working on this
-- schema.

ALTER TABLE model_calls ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE model_calls ADD COLUMN streamed INTEGER NOT NULL DEFAULT 0 CHECK (streamed IN (0, 1));
ALTER TABLE model_calls ADD COLUMN usage_source TEXT CHECK (usage_source IN ('reply', 'generation', 'none'));
ALTER TABLE model_calls ADD COLUMN output_unbounded INTEGER NOT NULL DEFAULT 0 CHECK (output_unbounded IN (0, 1));
ALTER TABLE model_price_figures ADD COLUMN max_output INTEGER;

CREATE TABLE model_call_checks (
  call_id INTEGER PRIMARY KEY REFERENCES model_calls (id),
  user_id TEXT NOT NULL REFERENCES users (id),
  -- 'pending': not read yet, or OpenRouter had no record yet; 'agrees': every
  -- figure OpenRouter's record holds equals the row's; 'differs': at least
  -- one does not (`differences`); 'corrected': as 'differs', with
  -- OpenRouter's cost above the row's, so the row now holds OpenRouter's
  -- cost; 'filled': the reply carried no usage, and
  -- the row now holds OpenRouter's record; 'missing': OpenRouter had no
  -- record of the call by the last attempt; 'failed': the app could not ask
  -- (no key, or OpenRouter refused), by the last attempt (`last_error`).
  state TEXT NOT NULL CHECK (state IN ('pending', 'agrees', 'differs', 'corrected', 'filled', 'missing', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,                        -- ISO 8601 UTC: when a pending check is next tried
  checked_at TEXT,                     -- ISO 8601 UTC: the last attempt
  last_error TEXT,
  -- OpenRouter's record of the call, as read.
  prompt_tokens INTEGER,               -- native_tokens_prompt: every input token
  completion_tokens INTEGER,           -- native_tokens_completion
  cached_tokens INTEGER,               -- native_tokens_cached
  reasoning_tokens INTEGER,            -- native_tokens_reasoning
  cost_usd REAL,                       -- total_cost, plus upstream_inference_cost when is_byok
  streamed INTEGER CHECK (streamed IN (0, 1)),
  cancelled INTEGER CHECK (cancelled IN (0, 1)),
  -- JSON: each figure that differs, as [the row's, OpenRouter's], e.g.
  -- {"cost_usd":[0.0012,0.0013]}; for 'corrected' and 'filled', the row's
  -- figures before OpenRouter's replaced them.
  differences TEXT
);

-- The check takes the pending checks that are due, oldest first.
CREATE INDEX model_call_checks_due ON model_call_checks (state, next_at);
-- Models › Usage reads one user's checks.
CREATE INDEX model_call_checks_user ON model_call_checks (user_id, call_id);
