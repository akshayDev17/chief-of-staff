// The one lease the price work that must not overlap takes (migration 0023):
// a refresh of the price snapshot (src/prices/refresh.ts) and a batch of the
// background host read (src/prices/host-reads.ts). A run that finds it held
// does nothing; one that stops is replaced once its lease has expired.

// A Cron Trigger's longest run, so a run that stopped is taken over only once
// it cannot be still running.
export const PRICE_WORK_LEASE_MS = 15 * 60_000;

// Run `work` holding the lease; undefined, without running it, when another
// run holds it. The lease is given up when `work` ends or throws.
export async function withPriceLease<T>(db: D1Database, now: Date, work: () => Promise<T>): Promise<T | undefined> {
  const expiresAt = new Date(now.getTime() + PRICE_WORK_LEASE_MS).toISOString();
  const { meta } = await db
    .prepare("INSERT INTO price_work_lease (id, expires_at) VALUES (1, ?1) ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at WHERE price_work_lease.expires_at <= ?2")
    .bind(expiresAt, now.toISOString())
    .run();
  if (!meta.changes) return undefined;
  try {
    return await work();
  } finally {
    await db.prepare("DELETE FROM price_work_lease WHERE id = 1 AND expires_at = ?1").bind(expiresAt).run();
  }
}
