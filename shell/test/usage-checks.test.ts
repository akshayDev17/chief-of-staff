// Models › Usage's "Checked against OpenRouter" card (T118): the credit
// OpenRouter drew for the current key against the app's count since it was
// made, and this month's calls against OpenRouter's record of each, with the
// calls that need a look, all in exact figures.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { attentionText, exactUsd, renderChecksCard, type ChecksCardInput } from "../src/models/usage-checks";
import { handleUsage } from "../src/models/usage-page";
import { USAGE_PATH } from "../src/paths";
import { checkDueCalls, type MonthChecks } from "../src/proxy/checks";
import { writeConnection } from "../src/proxy/connections";
import { writeLedgerRow, type LedgerRow } from "../src/proxy/ledger";
import { fakeFetch, ISSUED_KEY, keyReply } from "./fake-sources";
import { seedPrices, testPlugin, testSecrets, userFor, type TestPlugin } from "./test-plugin";

const NOW = new Date("2026-11-27T10:41:00Z");
const LATER = new Date("2026-11-27T10:45:00Z");
let userId: string;
let openrouter: TestPlugin;

const none: MonthChecks = { calls: {}, estimated: { calls: 0, usd: 0, unbounded: 0 }, attention: [] };
const card = (over: Partial<ChecksCardInput>) =>
  renderChecksCard({ checks: none, key: { usage: { monthlyUsd: 0, totalUsd: 0 }, readAt: NOW.toISOString() }, taskName: (t) => `Task ${t}`, modelName: (m) => `Model ${m}`, ...over });
// The page's words as read: a block (and a sub-line, which shows as its own
// line) apart from the next, inline tags dropped, entities decoded.
const text = (html: string) =>
  html
    .replace(/<\/(li|td|th|p|h2|tr|ul|table|div)>|<span class="u-sub[^"]*"[^>]*>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

describe("the card", () => {
  it("shows nothing before any call this month", () => {
    expect(card({})).toBe("");
  });

  it("says every checked call matches, and the credit drawn agrees within OpenRouter's rounding", () => {
    const html = card({
      checks: { ...none, calls: { agrees: 3, pending: 1 } },
      keySpend: { calls: 4, costUsd: 0.0123456, estimatedUsd: 0, unbounded: 0, pending: 1 },
      keySince: "2026-11-27T09:00:00.000Z",
      key: { usage: { monthlyUsd: 0.0123456, totalUsd: 0.0123459 }, readAt: NOW.toISOString() },
    });
    expect(text(html)).toContain("Every call checked so far matches OpenRouter's own record of it.");
    expect(text(html)).toContain("Credit drawn on your current key since you connected on 27 November at 09:00 UTC: $0.0123459 by OpenRouter's figure, $0.0123456 by the app's count of its 4 calls. They agree.");
    expect(text(html)).toContain("Each call this month against OpenRouter's record of it: 3 agree · 1 waits to be checked.");
    expect(html).not.toContain('class="verdict warn"');
  });

  it("names a gap in the credit drawn, with what the app knows of it", () => {
    const html = card({
      checks: { ...none, calls: { agrees: 1, pending: 2 }, estimated: { calls: 1, usd: 0.04, unbounded: 0 } },
      keySpend: { calls: 3, costUsd: 0.5, estimatedUsd: 0.04, unbounded: 0, pending: 2 },
      keySince: "2026-11-27T09:00:00.000Z",
      key: { usage: { monthlyUsd: 0.4, totalUsd: 0.4 }, readAt: NOW.toISOString() },
    });
    expect(text(html)).toContain("The app's count is $0.10 more. Known so far: 2 calls still wait for their check, and OpenRouter's figure may not include the newest calls yet; $0.04 of the app's count is an upper bound for replies that gave no usage.");
    expect(text(html)).toContain("1 reply gave no usage, so its cost is an upper bound for now.");
    const unknown = card({ checks: { ...none, calls: { agrees: 1 } }, keySpend: { calls: 1, costUsd: 0.5, estimatedUsd: 0, unbounded: 0, pending: 0 }, keySince: "2026-11-27T09:00:00.000Z", key: { usage: { monthlyUsd: 0.6, totalUsd: 0.6 }, readAt: "" } });
    expect(text(unknown)).toContain("The app's count is $0.10 less. The app knows no reason. Compare the calls on OpenRouter's Activity page.");
  });

  it("says why OpenRouter's figure for the key could not be read", () => {
    const html = card({ checks: { ...none, calls: { agrees: 1 } }, keySpend: { calls: 1, costUsd: 0.5, estimatedUsd: 0, unbounded: 0, pending: 0 }, keySince: "2026-11-27T09:00:00.000Z", key: { unread: "OpenRouter did not answer" } });
    expect(text(html)).toContain("The app could not read the credit OpenRouter drew for your current key just now: OpenRouter did not answer.");
  });

  it("leads with calls that differ, and lists each with both figures", () => {
    const html = card({
      checks: {
        ...none,
        calls: { agrees: 5, differs: 1, missing: 1, unchecked: 40, no_id: 2 },
        attention: [
          { at: "2026-11-27T10:30:12.000Z", task: "fill_form", model: "anthropic/claude-sonnet-5.5", callId: "gen-9", costUsd: 0.0123, state: "differs", estimated: false, unbounded: false, differences: { cost_usd: [0.0123, 0.0131], prompt_tokens: [7500, 7400] } },
          { at: "2026-11-27T10:20:00.000Z", task: "match", model: "openai/gpt-6-luna", callId: "gen-8", costUsd: 0.0001, state: "missing", estimated: false, unbounded: false },
        ],
      },
    });
    expect(html).toContain('class="verdict warn"');
    expect(text(html)).toContain("1 call this month differs from OpenRouter's own record.");
    expect(text(html)).toContain("5 agree · 1 differs · 1 has no record at OpenRouter");
    expect(text(html)).toContain("40 calls this month were made before the app checked calls, and are not checked.");
    expect(text(html)).toContain("2 calls OpenRouter refused before they began have no record to check.");
    expect(text(html)).toContain("2026-11-27 10:30 UTC Task fill_form Model anthropic/claude-sonnet-5.5 gen-9 Cost: $0.0123 here, $0.0131 at OpenRouter; Input tokens: 7,500 here, 7,400 at OpenRouter");
    expect(text(html)).toContain("OpenRouter has no record of this call.");
  });

  it("says when OpenRouter billed more than the app counted, and that the app now counts OpenRouter's cost", () => {
    const html = card({
      checks: {
        ...none,
        calls: { agrees: 2, corrected: 1 },
        attention: [{ at: "2026-11-27T10:30:12.000Z", task: "fill_form", model: "m", callId: "gen-9", costUsd: 0.0131, state: "corrected", estimated: false, unbounded: false, differences: { cost_usd: [0.0123, 0.0131] } }],
      },
    });
    expect(html).toContain('class="verdict warn"');
    expect(text(html)).toContain("OpenRouter billed more than the app counted for 1 call this month; the app now counts OpenRouter's cost.");
    expect(text(html)).toContain("2 agree · 1 was corrected up to OpenRouter's cost");
    expect(text(html)).toContain("Corrected to OpenRouter's cost, $0.0131, which the budget now counts: Cost: $0.0123 as first recorded, $0.0131 at OpenRouter.");
  });

  it("says what a reply with no usage holds until OpenRouter's record replaces it", () => {
    const pending = { at: "", task: "t", model: "m", callId: "gen-1", costUsd: 0.0421, state: "pending" as const, estimated: true, unbounded: false };
    expect(attentionText(pending)).toBe("The reply gave no usage: costed at list price as an upper bound, $0.0421, until OpenRouter's record is read.");
    expect(attentionText({ ...pending, state: "missing" })).toBe("OpenRouter has no record of this call.");
    expect(attentionText({ ...pending, state: "failed", lastError: "not connected" })).toBe("The app could not ask OpenRouter (not connected).");
  });

  it("flags a reply whose output could not be bounded as not bounded, never as an upper bound", () => {
    const call = { at: "2026-11-27T10:30:12.000Z", task: "match", model: "m", callId: "gen-cut", costUsd: 0.0002, state: "pending" as const, estimated: true, unbounded: true };
    const html = card({
      checks: { ...none, calls: { pending: 1 }, estimated: { calls: 1, usd: 0.0002, unbounded: 1 }, attention: [call] },
      keySpend: { calls: 1, costUsd: 0.0002, estimatedUsd: 0.0002, unbounded: 1, pending: 1 },
      keySince: "2026-11-27T09:00:00.000Z",
      key: { usage: { monthlyUsd: 0.05, totalUsd: 0.05 }, readAt: NOW.toISOString() },
    });
    expect(html).toContain('class="verdict warn"');
    expect(text(html)).toContain("1 reply gave no usage and is not bounded, so its cost is an estimate that may be low.");
    expect(text(html)).toContain("1 reply gave no usage: costed at list price as an estimate, $0.0002 in all, until OpenRouter's record replaces it.");
    expect(text(html)).toContain("1 of them is not bounded: neither the request nor OpenRouter sets the most output it could give, so its cost is an estimate from the output seen and may be below what OpenRouter bills.");
    const mixed = card({ checks: { ...none, calls: { pending: 3 }, estimated: { calls: 3, usd: 0.05, unbounded: 1 } } });
    expect(text(mixed)).toContain("3 replies gave no usage: costed at list price as an upper bound except for 1, $0.05 in all, until OpenRouter's record replaces them.");
    expect(text(card({ checks: { ...none, calls: { pending: 2 }, estimated: { calls: 2, usd: 0.05, unbounded: 0 } } }))).toContain("2 replies gave no usage: costed at list price as an upper bound, $0.05 in all");
    expect(text(html)).toContain("$0.0002 of the app's count is an estimate for replies that gave no usage, 1 of which is not bounded and may be below what OpenRouter drew.");
    expect(attentionText(call)).toBe(
      "Not bounded: the reply gave no usage, and neither the request nor OpenRouter sets the most output it could give, so its cost, $0.0002, is an estimate from the output seen and may be below what OpenRouter bills, until OpenRouter's record is read.",
    );
    expect(attentionText(call)).not.toContain("upper bound");
  });

  it("counts a reply filled from OpenRouter's record once, in the per-call summary", () => {
    const words = text(card({ checks: { ...none, calls: { agrees: 2, filled: 1 } } }));
    expect(words).toContain("Each call this month against OpenRouter's record of it: 2 agree · 1 was taken from OpenRouter's record.");
    expect(words).not.toContain("now carries OpenRouter's own figures");
  });

  it("gives dollars exactly, to seven places", () => {
    expect([exactUsd(0.95), exactUsd(0.0000101), exactUsd(4.125e-7), exactUsd(0), exactUsd(12.3)]).toEqual(["$0.95", "$0.0000101", "$0.0000004", "$0.00", "$12.30"]);
  });
});

describe("on the page", () => {
  const call = (over: Partial<LedgerRow>) =>
    writeLedgerRow(env.DB, {
      userId, at: NOW, task: "cover_letter", site: "none", provider: "openrouter", model: "test-sonnet", region: "global", pluginVersion: "test", status: 200,
      inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 100, longPrompt: false, durationMs: 10,
      costUsd: 0.5, costSource: "reported", usageSource: "reply", outputUnbounded: false, streamed: true, reasoningTokens: 0, costedConservatively: {}, ...over,
    });

  beforeEach(async () => {
    await seedPrices();
    userId = (await userFor("usage-sub")).id;
    openrouter = testPlugin();
    await writeConnection(env.DB, userId, openrouter, { method: "oauth_pkce", key_hash: "b".repeat(64) }, NOW);
    await testSecrets().put(userId, "openrouter", "key", ISSUED_KEY, NOW);
  });

  it("shows each call's check under the month's spend, once OpenRouter's records are read", async () => {
    await call({ providerCallId: "gen-a" });
    await call({ providerCallId: "gen-b", costUsd: 0.25 });
    openrouter.records["gen-a"] = { promptTokens: 1000, completionTokens: 100, cachedTokens: 0, reasoningTokens: 0, costUsd: 0.5 };
    openrouter.records["gen-b"] = { promptTokens: 1000, completionTokens: 100, cachedTokens: 0, reasoningTokens: 0, costUsd: 0.26 };
    expect((await checkDueCalls(env.DB, async () => ({ openrouter }), LATER)).states).toEqual({ agrees: 1, corrected: 1 });
    const response = await handleUsage(
      { db: env.DB, userId, now: LATER, secrets: testSecrets(), plugins: { openrouter }, fetcher: fakeFetch({ currentKey: () => keyReply({ usage: 0.76, usage_monthly: 0.76 }) }) },
      new Request(`https://cos.example.com${USAGE_PATH}?live=1`),
    );
    const html = await response.text();
    const checks = text(html.slice(html.indexOf('aria-labelledby="checks-h"'), html.indexOf('aria-labelledby="by-models-h"')));
    // OpenRouter billed more for gen-b: the app now counts its cost.
    expect(checks).toContain("OpenRouter billed more than the app counted for 1 call this month; the app now counts OpenRouter's cost.");
    expect(checks).toContain("$0.76 by OpenRouter's figure, $0.76 by the app's count of its 2 calls. They agree.");
    expect(checks).toContain("Cover letters Test Sonnet gen-b Corrected to OpenRouter's cost, $0.26, which the budget now counts: Cost: $0.25 as first recorded, $0.26 at OpenRouter.");
    // It sits between the spend and the tables.
    expect(html.indexOf('id="spend-h"')).toBeLessThan(html.indexOf('id="checks-h"'));
  });
});
