// Models › Usage's "Checked against OpenRouter" card (T118; design-v3 1.7,
// Record B): what OpenRouter's own records say of the app's count, so a gap
// shows where the user looks at their spend.
//
//   renderChecksCard(input) -> HTML
//
// Two comparisons, each with its figures:
// - the credit OpenRouter drew for the current key since it was made (its
//   `usage` plus `byok_usage`, read live with the key) against the app's
//   count of its calls since then (the key is made at Connect, so every call
//   since went through it);
// - each call against OpenRouter's record of it (src/proxy/checks.ts), this
//   month: how many agree, differ, were corrected up to OpenRouter's cost,
//   wait, have no record or could not be
//   checked, and the replies that gave no usage, still costed at list price
//   as an upper bound (flagged as not bounded when the app could not bound
//   their output) or since filled from OpenRouter's record.
// Then the newest calls that need a look, each with what differs, as the
// app's figure and OpenRouter's. Every figure is exact, to the cent's
// hundred-thousandth, because the two sides agree only within OpenRouter's
// rounding (COST_ROUNDING_USD).

import { esc } from "../prices/page";
import { OPENROUTER_ACTIVITY_URL } from "../providers/openrouter";
import type { KeyFigure } from "../proxy/budget-bar";
import { COST_ROUNDING_USD, type AttentionCall, type Differences, type KeySpend, type MonthChecks } from "../proxy/checks";

export interface ChecksCardInput {
  checks: MonthChecks;
  // The app's count since the current key was made, and when that was.
  keySpend?: KeySpend;
  keySince?: string;
  key: KeyFigure;
  // Names for a call's task and model, as the page's tables name them.
  taskName: (id: string) => string;
  modelName: (id: string) => string;
}

// Dollars to seven places, trailing zeros dropped (at least two places).
export const exactUsd = (usd: number): string => {
  const fixed = usd.toFixed(7).replace(/0+$/, "");
  const [whole, frac = ""] = fixed.split(".");
  return `$${whole}.${frac.padEnd(2, "0")}`;
};

const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
const dayMonthTime = (iso: string) =>
  `${new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })} at ${iso.slice(11, 16)} UTC`;

// Each figure of a check, as the card names it.
const FIGURES: Record<string, { name: string; usd?: true }> = {
  prompt_tokens: { name: "Input tokens" },
  completion_tokens: { name: "Output tokens" },
  cached_tokens: { name: "Cached input tokens" },
  reasoning_tokens: { name: "Reasoning tokens" },
  cost_usd: { name: "Cost", usd: true },
};

// Each figure that differs, named, as the app's and OpenRouter's: "Cost:
// $0.0123 here, $0.0131 at OpenRouter".
export const differencesText = (differences: Differences, here = "here"): string =>
  Object.entries(differences)
    .map(([field, [ours, theirs]]) => {
      const f = FIGURES[field] ?? { name: field };
      const show = (n: number) => (f.usd ? exactUsd(n) : count(n));
      return `${f.name}: ${show(ours)} ${here}, ${show(theirs)} at OpenRouter`;
    })
    .join("; ");

// What a call that needs a look shows: each figure that differs, or why it
// could not be checked, or that its reply gave no usage.
export function attentionText(c: AttentionCall): string {
  if (c.state === "differs" && c.differences) return differencesText(c.differences);
  if (c.state === "corrected" && c.differences) return `Corrected to OpenRouter's cost, ${exactUsd(c.costUsd)}, which the budget now counts: ${differencesText(c.differences, "as first recorded")}.`;
  if (c.state === "missing") return "OpenRouter has no record of this call.";
  if (c.state === "failed") return `The app could not ask OpenRouter${c.lastError ? ` (${c.lastError})` : ""}.`;
  if (c.estimated) {
    const until = c.state === "pending" ? "until OpenRouter's record is read" : "and OpenRouter's record could not replace it";
    if (c.unbounded) return `Not bounded: the reply gave no usage, and neither the request nor OpenRouter sets the most output it could give, so its cost, ${exactUsd(c.costUsd)}, is an estimate from the output seen and may be below what OpenRouter bills, ${until}.`;
    return `The reply gave no usage: costed at list price as an upper bound, ${exactUsd(c.costUsd)}, ${until}.`;
  }
  return "";
}

function drawdownLine(input: ChecksCardInput): string {
  const { key, keySpend, keySince } = input;
  if (!keySpend || !keySince) return "";
  if ("unread" in key) return `<li>The app could not read the credit OpenRouter drew for your current key just now: ${esc(key.unread)}.</li>`;
  if ("reading" in key) return `<li>The credit OpenRouter drew for your current key is being read now.</li>`;
  const drawn = key.usage.totalUsd;
  if (drawn === undefined) return `<li>OpenRouter's reply for your current key held no all-time figure, so its credit drawn cannot be compared.</li>`;
  const counted = keySpend.costUsd;
  const head = `Credit drawn on your current key since you connected on ${dayMonthTime(keySince)}: <strong>${exactUsd(drawn)}</strong> by OpenRouter's figure, <strong>${exactUsd(counted)}</strong> by the app's count of its ${plural(keySpend.calls, "call")}.`;
  const gap = counted - drawn;
  if (Math.abs(gap) <= COST_ROUNDING_USD * Math.max(1, keySpend.calls)) return `<li>${head} They agree.</li>`;
  const why = [
    ...(keySpend.pending ? [`${plural(keySpend.pending, "call")} still wait for their check, and OpenRouter's figure may not include the newest calls yet`] : []),
    ...(keySpend.estimatedUsd > 0
      ? [
          `${exactUsd(keySpend.estimatedUsd)} of the app's count is ${keySpend.unbounded ? "an estimate" : "an upper bound"} for replies that gave no usage` +
            (keySpend.unbounded ? `, ${plural(keySpend.unbounded, "of which is", "of which are")} not bounded and may be below what OpenRouter drew` : ""),
        ]
      : []),
  ];
  const known = why.length ? ` Known so far: ${why.join("; ")}.` : ` The app knows no reason. Compare the calls on <a href="${OPENROUTER_ACTIVITY_URL}" target="_blank" rel="noopener noreferrer">OpenRouter's Activity page</a>.`;
  return `<li>${head} The app's count is ${exactUsd(Math.abs(gap))} ${gap > 0 ? "more" : "less"}.${known}</li>`;
}

// "1 agrees", "2 agree": a count and its verb.
const says = (n: number | undefined, one: string, many: string) => (n ? `${count(n)} ${n === 1 ? one : many}` : "");

// How the estimated replies are costed: an upper bound only when none of
// them is unbounded.
const estimatedAs = (e: MonthChecks["estimated"]): string =>
  !e.unbounded ? "as an upper bound" : e.unbounded === e.calls ? "as an estimate" : `as an upper bound except for ${count(e.unbounded)}`;

function callsLine(checks: MonthChecks): string {
  const c = checks.calls;
  const parts = [
    says(c.agrees, "agrees", "agree"),
    says(c.filled, "was taken from OpenRouter's record", "were taken from OpenRouter's record"),
    says(c.differs, "differs", "differ"),
    says(c.corrected, "was corrected up to OpenRouter's cost", "were corrected up to OpenRouter's cost"),
    says(c.pending, "waits to be checked", "wait to be checked"),
    says(c.missing, "has no record at OpenRouter", "have no record at OpenRouter"),
    says(c.failed, "could not be checked", "could not be checked"),
  ].filter(Boolean);
  const lines = [
    parts.length ? `<li>Each call this month against OpenRouter's record of it: ${parts.join(" · ")}.</li>` : "",
    checks.estimated.calls
      ? `<li>${plural(checks.estimated.calls, "reply", "replies")} gave no usage: costed at list price ${estimatedAs(checks.estimated)}, ${exactUsd(checks.estimated.usd)} in all, until OpenRouter's record replaces ${checks.estimated.calls === 1 ? "it" : "them"}.</li>`
      : "",
    checks.estimated.unbounded
      ? `<li>${plural(checks.estimated.unbounded, "of them is", "of them are")} not bounded: neither the request nor OpenRouter sets the most output ${checks.estimated.unbounded === 1 ? "it" : "they"} could give, so ${checks.estimated.unbounded === 1 ? "its cost is an estimate" : "their cost is an estimate"} from the output seen and may be below what OpenRouter bills.</li>`
      : "",
    c.unchecked ? `<li>${plural(c.unchecked, "call")} this month ${c.unchecked === 1 ? "was" : "were"} made before the app checked calls, and ${c.unchecked === 1 ? "is" : "are"} not checked.</li>` : "",
    c.no_id ? `<li>${plural(c.no_id, "call")} OpenRouter refused before ${c.no_id === 1 ? "it" : "they"} began ${c.no_id === 1 ? "has" : "have"} no record to check.</li>` : "",
  ];
  return lines.join("");
}

function headline(checks: MonthChecks): { text: string; warn: boolean } {
  const c = checks.calls;
  if (c.differs) return { text: `${plural(c.differs, "call")} this month ${c.differs === 1 ? "differs" : "differ"} from OpenRouter's own record.`, warn: true };
  if (c.corrected) return { text: `OpenRouter billed more than the app counted for ${plural(c.corrected, "call")} this month; the app now counts OpenRouter's cost.`, warn: true };
  if (c.missing || c.failed) {
    const n = (c.missing ?? 0) + (c.failed ?? 0);
    return { text: `${plural(n, "call")} this month could not be checked against OpenRouter's record.`, warn: true };
  }
  if (checks.estimated.unbounded) return { text: `${plural(checks.estimated.unbounded, "reply", "replies")} gave no usage and ${checks.estimated.unbounded === 1 ? "is" : "are"} not bounded, so ${checks.estimated.unbounded === 1 ? "its cost is" : "their cost is"} an estimate that may be low.`, warn: true };
  if (checks.estimated.calls) return { text: `${plural(checks.estimated.calls, "reply", "replies")} gave no usage, so ${checks.estimated.calls === 1 ? "its cost is" : "their cost is"} an upper bound for now.`, warn: true };
  if (c.agrees || c.filled) return { text: "Every call checked so far matches OpenRouter's own record of it.", warn: false };
  if (c.pending) return { text: "This month's calls are checked against OpenRouter's own record a minute or so after each call.", warn: false };
  return { text: "No call this month has been checked against OpenRouter's record.", warn: false };
}

function attentionTable(input: ChecksCardInput): string {
  const rows = input.checks.attention;
  if (!rows.length) return "";
  const body = rows
    .map(
      (c) => `<tr>
<td class="when">${esc(c.at.slice(0, 16).replace("T", " "))} UTC</td>
<td><span class="u-name">${esc(input.taskName(c.task))}</span><span class="u-sub">${esc(input.modelName(c.model))}</span>${c.callId ? `<span class="u-sub mono u-id" title="${esc(c.callId)}">${esc(c.callId)}</span>` : ""}</td>
<td>${esc(attentionText(c))}</td>
</tr>`,
    )
    .join("\n");
  return `<div class="tbl-wrap"><table class="usage checks" aria-label="Calls that need a look">
<thead><tr><th scope="col">When</th><th scope="col">Call</th><th scope="col">What OpenRouter's record says</th></tr></thead>
<tbody>
${body}
</tbody></table></div>`;
}

export function renderChecksCard(input: ChecksCardInput): string {
  const { checks } = input;
  const any = Object.values(checks.calls).some((n) => (n ?? 0) > 0);
  if (!any) return "";
  const { text, warn } = headline(checks);
  return `<section class="card checks-card" aria-labelledby="checks-h"><h2 id="checks-h">Checked against OpenRouter</h2>
<p class="verdict${warn ? " warn" : ""}">${esc(text)}</p>
<ul class="small facts">${drawdownLine(input)}${callsLine(checks)}</ul>
${attentionTable(input)}
</section>`;
}

export const CHECKS_CSS = `
.checks-card .verdict { margin: 0 0 6px; font-weight: 600; }
.checks-card .verdict.warn { color: var(--warn); }
.checks-card .facts { margin: 0 0 8px; padding-left: 20px; }
.checks-card .facts li + li { margin-top: 2px; }
table.usage.checks { table-layout: auto; }
table.usage.checks th:first-child { width: 7.5rem; }
table.usage.checks td { vertical-align: top; }
table.usage.checks .when { white-space: nowrap; font-variant-numeric: tabular-nums; }
@media (max-width: 639px) {
  table.usage.checks th:first-child { width: 5.5rem; }
  table.usage.checks .when { white-space: normal; }
}
`;
