// The proxy cost on the Admin · NodeMaven card (AKS-32): each user's data
// used this UTC month, from that user's own NodeMaven sub-user (GET
// /statistics/data/ with the sub-user's name, api.ts), its cost at
// NodeMaven's price per GB (prices/nodemaven.json: NodeMaven's API reports
// no price for the account's plan), and the month's total. Read when the
// card opens, never on a timer. NodeMaven's usage arrives several minutes
// late ("Usage from your last session can appear on your balance several
// minutes after you stop using the proxy",
// https://docs.nodemaven.com/troubleshooting/traffic-deduction-delay), and
// the card says so beside the figures.
//
//   readProxyCost(deps, link, now) -> ProxyCost
//   usdFor(bytes) -> number

import table from "../../prices/nodemaven.json";
import { readDataUsedThisMonth } from "./api";
import { readSubUser, readSubUserIds, type Link, type OwnerVault } from "./store";

export const NODEMAVEN_PRICE = table;

export const usdFor = (bytes: number): number => (bytes / table.bytesPerGB) * table.usdPerGB;

export interface UserCost {
  userId: string;
  email: string;
  // Absent with `unread`: NodeMaven's figure could not be read.
  bytes?: number;
  usd?: number;
  unread?: string;
}

export interface ProxyCost {
  rows: UserCost[];
  totalBytes: number;
  totalUsd: number;
  // True when any user's figure could not be read, so the total leaves it out.
  partial: boolean;
  // The 1st of the month, YYYY-MM-DD.
  from: string;
  readAt: string;
}

export interface CostDeps {
  db: D1Database;
  vault: OwnerVault;
  fetcher?: typeof fetch;
}

// Every user with a sub-user on the connected account; a user with none has
// had no sitting or application on it and has used nothing.
export async function readProxyCost(deps: CostDeps, link: Link, now: Date): Promise<ProxyCost> {
  const ids = await readSubUserIds(deps.db);
  const emails = new Map(
    (await deps.db.prepare("SELECT id, email FROM users").all<{ id: string; email: string }>()).results.map((u) => [u.id, u.email]),
  );
  const rows = await Promise.all(
    ids.map(async (userId): Promise<UserCost> => {
      const email = emails.get(userId) ?? userId;
      const sub = await readSubUser(deps.db, deps.vault, link, userId);
      if (!sub) return { userId, email, unread: "its sub-user's details are missing from the vault" };
      const read = await readDataUsedThisMonth(link.appKey.secret, sub.username, now, deps.fetcher);
      return read.ok ? { userId, email, bytes: read.value, usd: usdFor(read.value) } : { userId, email, unread: read.refusal.message };
    }),
  );
  const read = rows.filter((r) => r.bytes !== undefined);
  const totalBytes = read.reduce((sum, r) => sum + r.bytes!, 0);
  return {
    rows,
    totalBytes,
    totalUsd: usdFor(totalBytes),
    partial: read.length < rows.length,
    from: `${now.toISOString().slice(0, 8)}01`,
    readAt: now.toISOString(),
  };
}
