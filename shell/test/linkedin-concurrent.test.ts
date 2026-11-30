// Real overlap, not a seeded claim: starts that run together on one Chief (T26, chief.ts startSitting). Exactly one takes the slot; a start whose Run.begin is in flight is never freed as lost.
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { addUser, at } from "./objects-fixture";
import { TAG } from "./run-fixture";

it("three overlapping sitting starts: exactly one takes the slot, keeps it, and none is closed as lost", async () => {
  for (let i = 0; i < 5; i++) {
    const userId = await addUser();
    const chief = env.CHIEF.getByName(userId);
    const start = (n: number) => chief.startSitting({ userId, type: "linkedin_sitting", imageTag: TAG }, at(n));
    const results = await Promise.allSettled([start(0), start(1), start(2)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    expect(ok.length).toBe(1);
    expect(bad.length).toBe(2);
    const winner = (ok[0] as PromiseFulfilledResult<{ runId: string }>).value.runId;
    expect(await chief.linkedin(userId, at(3))).toMatchObject({ sittingRun: winner });
    const rec = await chief.linkedinRecord(userId);
    expect(rec.sittings.map((s) => [s.runId, s.endedHow])).toEqual([[winner, null]]);
  }
});
