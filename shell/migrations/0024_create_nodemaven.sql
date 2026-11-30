-- The owner's NodeMaven connection and each user's NodeMaven sub-user
-- (T28, AKS-32; src/nodemaven/README.md).
--
-- Nothing here is secret. The app's own NodeMaven key and the chosen state
-- are in the owner's vault, and each sub-user's username and password too
-- (vault_items, src/vault.ts); these rows only say whose vault that is and
-- which sub-users exist.

-- One row at most: the account connected on the Admin · NodeMaven card,
-- the owner's own row; `user_id` is the owner whose vault holds its key and
-- state.
CREATE TABLE nodemaven_connection (
  only INTEGER PRIMARY KEY CHECK (only = 1),
  user_id TEXT NOT NULL REFERENCES users (id),
  connected_at TEXT NOT NULL
);

-- Each app user's one sub-user on the connected account, made at the start
-- of their first sitting or application on it. `nodemaven_id` is
-- NodeMaven's own id for it, which deletes it. Emptied with the connection.
CREATE TABLE nodemaven_sub_users (
  user_id TEXT PRIMARY KEY REFERENCES users (id),
  nodemaven_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
