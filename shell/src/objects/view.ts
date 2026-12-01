// The remote view's links (design-v3 3.6; T27), kept in the run's own `Run`
// object's storage (the `view_links` table of its sixth storage step, run.ts).
//
// The remote view streams the user's own Chrome, in the run's container,
// through the Worker (src/agent/container.ts forwardView). It opens only
// from a single-use link that ends within minutes, bound to its user:
//
// 1. The run's page (Admin · Runs, behind Access) makes a link for the
//    signed-in user's own run while it has a step in its container
//    (`mintViewLink`). Only the token's SHA-256 is kept.
// 2. Opening the link (src/objects/remote-view.ts, behind Access, the run
//    checked as the signed-in user's own) uses it once (`openViewLink`): it
//    is refused once used, or after VIEW_LINK_SECONDS. Opening gives the page
//    a key for one WebSocket.
// 3. The page's WebSocket spends the key (`spendViewKey`), within
//    VIEW_KEY_SECONDS. Only then is it forwarded to the container.
//
// So a link that was copied, opened twice or kept for later shows nothing.
// The page offers a new link instead, from the same signed-in session.

export const VIEW_LINK_SECONDS = 5 * 60;
export const VIEW_KEY_SECONDS = 60;

export type ViewRefusal = "unknown" | "used" | "expired";

export function createViewTables(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE view_links (
    token_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    key_hash TEXT UNIQUE,
    key_expires_at TEXT,
    key_used_at TEXT
  )`);
}

const randomToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

// A new link's token. Links older than a day are dropped as each is made.
export async function mintViewLink(sql: SqlStorage, at: Date): Promise<string> {
  const token = randomToken();
  sql.exec("DELETE FROM view_links WHERE created_at < ?", new Date(at.getTime() - 86_400_000).toISOString());
  sql.exec("INSERT INTO view_links (token_hash, created_at, expires_at) VALUES (?, ?, ?)", await sha256(token), at.toISOString(), new Date(at.getTime() + VIEW_LINK_SECONDS * 1000).toISOString());
  return token;
}

type LinkRow = { token_hash: string; expires_at: string; used_at: string | null };

// Uses a link once: the key for its one WebSocket, or why it opens nothing.
export async function openViewLink(sql: SqlStorage, token: string, at: Date): Promise<{ key: string } | { refused: ViewRefusal }> {
  if (!TOKEN.test(token)) return { refused: "unknown" };
  const hash = await sha256(token);
  const row = sql.exec<LinkRow>("SELECT token_hash, expires_at, used_at FROM view_links WHERE token_hash = ?", hash).toArray()[0];
  if (!row) return { refused: "unknown" };
  if (row.used_at !== null) return { refused: "used" };
  if (Date.parse(row.expires_at) <= at.getTime()) return { refused: "expired" };
  const key = randomToken();
  const taken = sql
    .exec("UPDATE view_links SET used_at = ?, key_hash = ?, key_expires_at = ? WHERE token_hash = ? AND used_at IS NULL RETURNING token_hash", at.toISOString(), await sha256(key), new Date(at.getTime() + VIEW_KEY_SECONDS * 1000).toISOString(), hash)
    .toArray();
  return taken.length ? { key } : { refused: "used" };
}

// Spends an opened link's key on its one WebSocket.
export async function spendViewKey(sql: SqlStorage, key: string, at: Date): Promise<boolean> {
  if (!TOKEN.test(key)) return false;
  const spent = sql
    .exec("UPDATE view_links SET key_used_at = ? WHERE key_hash = ? AND key_used_at IS NULL AND key_expires_at > ? RETURNING token_hash", at.toISOString(), await sha256(key), at.toISOString())
    .toArray();
  return spent.length === 1;
}
