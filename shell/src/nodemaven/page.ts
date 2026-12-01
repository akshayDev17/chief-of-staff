// Admin · NodeMaven (AKS-32), the owner's one card for the home internet
// addresses every user's LinkedIn and portal browsers go out through:
// Connect NodeMaven, the state, the traffic left, whether browsers can
// start, every extra key on the account with the emergency "Revoke every
// extra key" (AKS-182), the vendor guide, and the proxy cost per user this
// month.
//
//   GET  /chief-of-staff/admin/nodemaven[?confirm=disconnect|switch|revoke-all|revoke-all-key][&change=state]   the page, or with Accept: application/json its <main>
//   POST /chief-of-staff/admin/nodemaven/connect      api_key: the owner's key, used once (connect.ts)
//   POST /chief-of-staff/admin/nodemaven/state        state: NodeMaven's code for it
//   POST /chief-of-staff/admin/nodemaven/disconnect   [then=connect]: revoke the app's key, forget it
//   POST /chief-of-staff/admin/nodemaven/revoke-all   [owner_key: the owner's key, used once]: revoke every extra key, forget the app's
//
// Owner only: every viewer is the owner until invitations bring friends
// (T45), who never get this card. Everything shown is read from NodeMaven
// when the card opens (gate.ts, cost.ts), never on a timer. Nothing reloads
// the page or changes its address: the script sends each form and view link
// in place with Accept: application/json and swaps in the <main> the server
// answers with. Without the script each form posts and redirects back
// (post-redirect-get), any problem in a flash cookie shown once. The owner's
// key is never echoed back: its field is always empty.

import { adminHead } from "../admin-tabs";
import { ADMIN_NODEMAVEN_PATH } from "../paths";
import { esc, nbDate } from "../prices/page";
import { PAGE_STYLE } from "../providers/page-style";
import { APP_KEY_NAME, NODEMAVEN_DASHBOARD, readApiKeys, readIndianStates, type AccountStatus, type ApiKeyRow, type IndianState } from "./api";
import { chooseState, connectNodeMaven, disconnectNodeMaven, revokeEveryExtraKey, type ConnectDeps } from "./connect";
import { NODEMAVEN_PRICE, readProxyCost, type ProxyCost } from "./cost";
import { readGate, stopText, type Stop } from "./gate";
import type { Link } from "./store";

// `revoke-all` asks before "Revoke every extra key"; `revoke-all-key` asks
// for the owner's main key after NodeMaven refused the app's for it.
const CONFIRMS = ["disconnect", "switch", "revoke-all", "revoke-all-key"] as const;
// What to show; it changes nothing.
export interface View {
  confirm?: (typeof CONFIRMS)[number];
  changeState?: boolean;
}

export interface Flash {
  problem?: string;
  details?: string;
  openNodeMaven?: true;
  said?: string;
}

export interface CardState {
  link?: Link;
  account?: AccountStatus;
  stop?: Stop;
  // NodeMaven's states, read for the picker; a string when they could not be.
  states?: IndianState[] | string;
  // Every sub-key on the account, read as the card opens; a string when it could not be.
  keys?: ApiKeyRow[] | string;
  cost?: ProxyCost;
  // When the app read the account on this page load: the traffic left's "as of".
  readAt: string;
  view: View;
  flash: Flash;
}

// The vendor guide (AKS-32 "The vendor guide"), written from NodeMaven's own
// pages: the action lines, then the details collapsed. Nothing is copied
// from NodeMaven's Proxy Setup: every session goes through a sub-user.
export const GUIDE = {
  checkedOn: "2026-11-30",
  steps: [
    `Sign up at <a class="ext" href="https://nodemaven.com/" target="_blank" rel="noopener noreferrer">NodeMaven</a> with an email address.`,
    "Buy the $3.50 trial (750 MB) or a plan. Pay in crypto.",
    "Copy your API key: click your email at the bottom of the dashboard's left menu, then Profile, then API key.",
    "Paste it here and choose your state.",
  ],
  about: [
    `The app uses your key once, to make its own key on your account, named "${APP_KEY_NAME}". Your key is then dropped. Only the app's key and your state are kept, in your vault.`,
    "NodeMaven has no way to limit what a key can do, so the app's key can do what yours can. It can be revoked on its own: Disconnect revokes it.",
    "Each user gets their own NodeMaven sub-user on your account at their first sitting or application, so each user's data and cost show here.",
    "Every session goes to the one state you choose, in a city NodeMaven picks. A new session gets a new address.",
    "NodeMaven bills by data used: the $3.50 trial for 750 MB, then about $5 per GB, never expiring.",
    `NodeMaven says no identity documents are needed "at the moment", and may ask for them later.`,
  ],
  pages: [
    { label: "API key (Profile, API key)", href: "https://docs.nodemaven.com/proxy-api/overview" },
    { label: "API keys", href: "https://docs.nodemaven.com/proxy-api/api-keys" },
    { label: "Locations", href: "https://docs.nodemaven.com/proxy-api/locations" },
    { label: "Sub-users", href: "https://docs.nodemaven.com/proxy-api/sub-users" },
    { label: "Free trial", href: "https://docs.nodemaven.com/billing/free-trial" },
    { label: "Pricing", href: "https://nodemaven.com/pricing" },
  ],
};

const action = (verb: string) => `${ADMIN_NODEMAVEN_PATH}/${verb}`;
export const viewQuery = (view: View): string => {
  const q = new URLSearchParams();
  if (view.confirm) q.set("confirm", view.confirm);
  if (view.changeState) q.set("change", "state");
  return q.toString();
};
const viewHref = (view: View) => {
  const q = viewQuery(view);
  return q ? `${ADMIN_NODEMAVEN_PATH}?${q}` : ADMIN_NODEMAVEN_PATH;
};
export function parseView(params: URLSearchParams): View {
  const confirm = CONFIRMS.find((c) => c === params.get("confirm"));
  return {
    ...(confirm ? { confirm } : {}),
    ...(params.get("change") === "state" ? { changeState: true } : {}),
  };
}

const ext = (href: string, label: string, cls = "ext") => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
const hhmm = (iso: string) => (/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(iso) ? `${iso.slice(11, 16)} UTC` : "");
const dayMonth = (day: string) => `${Number(day.slice(8, 10))} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(day.slice(5, 7)) - 1]}`;

// Decimal units, as NodeMaven's price per GB is costed (prices/nodemaven.json).
export function dataText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes > 0) return "under 1 MB";
  return "0 MB";
}
export const moneyText = (usd: number): string => (usd > 0 && usd < 0.005 ? "under $0.01" : `$${usd.toFixed(2)}`);

const guideAbout = () =>
  `<ul class="small">${GUIDE.about.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
<p class="small">Checked on ${nbDate(GUIDE.checkedOn)}: ${GUIDE.pages.map((p) => ext(p.href, p.label)).join(" · ")}</p>`;

function statePicker(states: IndianState[] | string | undefined, current: IndianState | undefined, cancel: boolean): string {
  if (typeof states === "string" || !states) {
    return `<p>NodeMaven's list of states couldn't be read: ${esc(states ?? "no answer")}</p>
<div class="acts"><a class="btn primary" href="${esc(viewHref(cancel ? { changeState: true } : {}))}" data-view data-k="again">Try again</a>${cancel ? `<a class="link" href="${ADMIN_NODEMAVEN_PATH}" data-view data-k="cancel-state">Cancel</a>` : ""}</div>`;
  }
  const options = states.map((s) => `<option value="${esc(s.code)}"${s.code === current?.code ? " selected" : ""}>${esc(s.name)}</option>`).join("");
  return `<form class="pick" method="post" action="${action("state")}" data-fetch>
<label for="nm-state">Which state?</label>
<div class="field-row"><select id="nm-state" name="state" required data-k="state"><option value=""${current ? "" : " selected"} disabled>Choose a state</option>${options}</select>
<button type="submit" class="btn primary" data-k="use-state">Use this state</button>${cancel ? `<a class="link" href="${ADMIN_NODEMAVEN_PATH}" data-view data-k="cancel-state">Cancel</a>` : ""}</div>
</form>
<p class="small muted">Every session of every user goes to this state, in a city NodeMaven picks.</p>`;
}

// The one direct action for a stop, as the next step.
function stopAction(stop: Stop): string {
  switch (stop.kind) {
    case "traffic_out":
      return ext(NODEMAVEN_DASHBOARD, "Top up", "btn primary small ext");
    case "key_refused":
      return `<a class="btn primary small" href="${esc(viewHref({ confirm: "switch" }))}" data-view data-k="reconnect">Connect NodeMaven again</a>`;
    case "account_off":
    case "sub_users_off":
      return ext(NODEMAVEN_DASHBOARD, "Open NodeMaven", "btn primary small ext");
    case "no_answer":
      return `<a class="btn primary small" href="${ADMIN_NODEMAVEN_PATH}" data-view data-k="again">Try again</a>`;
    default:
      return "";
  }
}

function confirmBlock(view: View): string {
  if (view.confirm === "disconnect") {
    return `<div class="confirm" role="alertdialog" aria-labelledby="disc-q"><p id="disc-q"><strong>Disconnect NodeMaven?</strong> The app revokes its key at NodeMaven and deletes it from your vault. No LinkedIn or portal browser starts until you connect again.</p>
<div class="acts"><form method="post" action="${action("disconnect")}" data-fetch><button type="submit" class="btn small danger-o" data-k="disc-yes">Disconnect</button></form><a class="link" href="${ADMIN_NODEMAVEN_PATH}" data-view data-k="disc-no" data-autofocus>Cancel</a></div></div>`;
  }
  if (view.confirm === "switch") {
    return `<div class="confirm" role="alertdialog" aria-labelledby="switch-q"><p id="switch-q"><strong>Connect a different NodeMaven account?</strong> The app revokes its key on this account and forgets its sub-users. Data and cost start from zero on the new account.</p>
<div class="acts"><form method="post" action="${action("disconnect")}" data-fetch><input type="hidden" name="then" value="connect"><button type="submit" class="btn small danger-o" data-k="switch-yes">Disconnect this account</button></form><a class="link" href="${ADMIN_NODEMAVEN_PATH}" data-view data-k="switch-no" data-autofocus>Cancel</a></div></div>`;
  }
  return "";
}

const fullDate = (iso: string) => (/^\d{4}-\d\d-\d\d/.test(iso) ? `${dayMonth(iso)} ${iso.slice(0, 4)}` : "");

// One extra key: its name, whether it is the app's own, revoked, expired or
// active, when it was made and when it expires. Never its secret.
function keyRow(k: ApiKeyRow, appKeyId: string, readAt: string): string {
  const expired = k.expiresAt !== null && Date.parse(k.expiresAt) <= Date.parse(readAt);
  const status = !k.enabled ? `<span class="pill bad">Revoked</span>` : expired ? `<span class="pill warn">Expired</span>` : `<span class="pill ok">Active</span>`;
  const mine = k.id !== "" && k.id === appKeyId ? ` <span class="pill">This app's key</span>` : "";
  const expiry = k.expiresAt === null ? "never expires" : `${expired ? "expired" : "expires"} ${fullDate(k.expiresAt)}`;
  return `<li><span class="kname">${esc(k.name)}</span>${mine} ${status}<span class="kmeta">Made ${fullDate(k.createdAt)} · ${expiry}</span></li>`;
}

// Every extra key on the account (AKS-182), read once as the card opens,
// what Regenerate does (the owner's live test in the sandbox, 2026-12-01:
// after Regenerate the app's key still worked), and the emergency revoke.
function keysPart(state: CardState, link: Link): string {
  const { keys, view } = state;
  const list =
    typeof keys === "string" || !keys
      ? `<p>NodeMaven's list of keys couldn't be read: ${esc(keys ?? "no answer")} <a class="link" href="${esc(viewHref(view))}" data-view data-k="keys-again">Try again</a></p>`
      : keys.length
        ? `<ul class="keylist">${keys.map((k) => keyRow(k, link.appKey.id, state.readAt)).join("")}</ul>`
        : `<p class="muted">NodeMaven lists none.</p>`;
  let act = `<a class="btn small danger-o" href="${esc(viewHref({ confirm: "revoke-all" }))}" data-view data-k="revoke-all">Revoke every extra key</a>`;
  if (view.confirm === "revoke-all") {
    act = `<div class="confirm" role="alertdialog" aria-labelledby="rev-q"><p id="rev-q"><strong>Revoke every extra key?</strong> Every key made from your main key stops at once, the app's own included. The app's NodeMaven connection ends: no LinkedIn or portal browser starts until you connect again with your main key.</p>
<div class="acts"><form method="post" action="${action("revoke-all")}" data-fetch><button type="submit" class="btn small danger-o" data-k="revoke-yes">Revoke every extra key</button></form><a class="link" href="${ADMIN_NODEMAVEN_PATH}" data-view data-k="revoke-no" data-autofocus>Cancel</a></div></div>`;
  } else if (view.confirm === "revoke-all-key") {
    act = `<form class="pick confirm" method="post" action="${action("revoke-all")}" data-fetch autocomplete="off" role="alertdialog" aria-labelledby="revk-q">
<p id="revk-q"><strong>Revoke them with your main key.</strong> It is used for this one call and not kept.</p>
<label for="nm-owner-key">Your NodeMaven API key</label>
<div class="field-row"><input id="nm-owner-key" name="owner_key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required data-k="owner-key" data-autofocus>
<button type="submit" class="btn small danger-o" data-k="revoke-key-yes">Revoke every extra key</button><a class="link" href="${ADMIN_NODEMAVEN_PATH}" data-view data-k="revoke-no">Cancel</a></div>
</form>`;
  }
  return `<div class="keys">
<p><strong>Extra keys</strong> <span class="muted">Made from your main key. NodeMaven's dashboard doesn't list them.</span></p>
${list}
<p class="small muted">Regenerating your main key in NodeMaven doesn't revoke these (tested 1 Dec 2026). After a leak, revoke them all here.</p>
${act}
</div>`;
}

function card(state: CardState): string {
  const { link, view } = state;
  if (!link) {
    if (state.stop?.kind === "app_not_configured") {
      return `<h3>NodeMaven <span class="pill warn">Not set up</span></h3><p>${esc(stopText(state.stop))} Set VAULT_KEY (README, "Releasing the shell").</p>`;
    }
    return `<h3>NodeMaven <span class="pill">Not connected</span></h3>
<ol class="steps">${GUIDE.steps.map((s) => `<li>${s}</li>`).join("")}</ol>
<form class="pick" method="post" action="${action("connect")}" data-fetch autocomplete="off">
<label for="nm-key">Your NodeMaven API key</label>
<div class="field-row"><input id="nm-key" name="api_key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required data-k="key">
<button type="submit" class="btn primary" data-k="connect">Connect NodeMaven</button></div>
</form>
<details><summary>What this does</summary>${guideAbout()}</details>`;
  }
  const leave =
    confirmBlock(view) ||
    `<div class="acts end"><a class="link" href="${esc(viewHref({ confirm: "switch" }))}" data-view data-k="switch">Connect a different NodeMaven account</a><a class="link danger" href="${esc(viewHref({ confirm: "disconnect" }))}" data-view data-k="disc">Disconnect</a></div>`;
  if (!link.state) {
    return `<h3>NodeMaven <span class="pill warn">Choose a state</span></h3>
${statePicker(state.states, undefined, false)}
${keysPart(state, link)}
${leave}`;
  }
  const stop = state.stop;
  const pill = stop ? `<span class="pill warn">Browsers stopped</span>` : `<span class="pill ok">Connected · key in your vault</span>`;
  const stateLine = view.changeState
    ? statePicker(state.states, link.state, true)
    : `<p><strong>State</strong> ${esc(link.state.name)} · <a class="link" href="${esc(viewHref({ changeState: true }))}" data-view data-k="change">Change</a></p>`;
  const a = state.account;
  const traffic = a
    ? `<p><strong>Traffic left</strong> <span class="num">${dataText(a.trafficLeftBytes)}</span> <span class="muted">as of ${hhmm(state.readAt)}</span>${stop?.kind === "traffic_out" ? "" : ` · ${ext(NODEMAVEN_DASHBOARD, "Top up")}`}</p>`
    : "";
  const browsers = stop
    ? `<div class="stop" role="status"><p>${esc(stopText(stop))}</p>${stopAction(stop)}</div>`
    : `<p><strong>Browsers</strong> Can start through NodeMaven.</p>`;
  return `<h3>NodeMaven ${pill}</h3>
<div class="facts">${stateLine}${traffic}${browsers}</div>
${keysPart(state, link)}
<details><summary>NodeMaven guide</summary><ol class="steps small">${GUIDE.steps.map((s) => `<li>${s}</li>`).join("")}</ol>${guideAbout()}</details>
${leave}`;
}

function costSection(cost: ProxyCost): string {
  const p = NODEMAVEN_PRICE;
  const rows = cost.rows.length
    ? cost.rows
        .map((r) =>
          r.bytes !== undefined
            ? `<tr><td>${esc(r.email)}</td><td class="num">${dataText(r.bytes)}</td><td class="num">${moneyText(r.usd!)}</td></tr>`
            : `<tr><td>${esc(r.email)}</td><td colspan="2" class="muted">couldn't be read: ${esc(r.unread ?? "")}</td></tr>`,
        )
        .join("\n")
    : `<tr class="none-yet"><td colspan="3">No sitting or application has gone through NodeMaven yet.</td></tr>`;
  return `<section class="block" aria-labelledby="h-cost">
<div class="block-head"><h2 id="h-cost">Proxy cost this month</h2><p class="sub"><span class="num">${moneyText(cost.totalUsd)}</span>${cost.partial ? " so far, without the rows that couldn't be read" : ""}, at $${p.usdPerGB.toFixed(2)} per GB</p></div>
<div class="panel cost">
<div class="tbl-wrap"><table aria-labelledby="h-cost">
<thead><tr><th scope="col">User</th><th scope="col" class="num">Data</th><th scope="col" class="num">Cost</th></tr></thead>
<tbody>
${rows}
</tbody>
<tfoot><tr><th scope="row">This month</th><td class="num">${dataText(cost.totalBytes)}</td><td class="num">${moneyText(cost.totalUsd)}</td></tr></tfoot>
</table></div>
<p class="small muted">Since ${dayMonth(cost.from)}, from each user's own NodeMaven sub-user, read at ${hhmm(cost.readAt)}. NodeMaven's figures arrive several minutes late.</p>
<details class="small"><summary>How it's priced</summary><p>NodeMaven's ${esc(p.plan)} price, $${p.usdPerGB.toFixed(2)} per GB (${ext(p.source, "nodemaven.com/pricing")}, read ${nbDate(p.read)}). NodeMaven's API doesn't give your plan's own price.</p></details>
</div>
</section>`;
}

function bannerPart(flash: Flash): string {
  const problem = flash.problem
    ? `<div class="banner warn" role="alert">${esc(flash.problem)}${flash.openNodeMaven ? ` ${ext(NODEMAVEN_DASHBOARD, "Open NodeMaven")}` : ""}${flash.details ? `<details><summary>Details</summary><p class="small">${esc(flash.details)}</p></details>` : ""}</div>`
    : "";
  const said = flash.said ? `<div class="banner ok" role="status">${esc(flash.said)}</div>` : "";
  return problem + said;
}

export function renderMain(state: CardState): string {
  return `${adminHead(ADMIN_NODEMAVEN_PATH)}
<div data-part="banner">${bannerPart(state.flash)}</div>
<section class="block" aria-labelledby="h-nm">
<div class="block-head"><h2 id="h-nm">Home internet addresses</h2><p class="sub">Every user's LinkedIn and portal browsers go out through your NodeMaven account.</p></div>
<div class="panel nmcard">${card(state)}</div>
</section>
${state.cost ? costSection(state.cost) : ""}`;
}

// The card's layout on the Providers page's sheet (page-style.ts).
const CSS = `
.muted { color: var(--muted); }
.nmcard { padding: 18px var(--card-pad); display: grid; gap: 12px; }
.nmcard h3 { font-size: 16px; line-height: 24px; font-weight: 700; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.nmcard .steps { padding-left: 20px; list-style: decimal; display: grid; gap: 4px; }
.nmcard .facts { display: grid; gap: 6px; }
.nmcard .facts strong { display: inline-block; min-width: 7.5em; font-weight: 400; color: var(--muted); }
.nmcard .pick { display: grid; gap: 6px; }
.nmcard .pick label { font-size: 14px; }
.nmcard .field-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.nmcard .field-row input, .nmcard .field-row select { flex: 1 1 260px; min-width: 0; max-width: 420px; height: var(--control-h); padding: 0 10px; border: 1px solid var(--control); border-radius: var(--radius-control); background: var(--surface); color: var(--text); font: inherit; font-size: 14px; }
.nmcard .field-row input:focus, .nmcard .field-row select:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); } /* taste-skill-ignore: focus ring, not a shadow */
.nmcard .acts { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
.nmcard .acts.end { padding-top: 10px; border-top: 1px solid var(--rule); }
.nmcard .stop { display: grid; gap: 8px; justify-items: start; padding: 10px 12px; border-radius: var(--radius-control); background: var(--pill-warning-bg); color: var(--pill-warning-ink); }
.nmcard details, .cost details { font-size: var(--fs-small); }
.nmcard details > summary, .cost details > summary { cursor: pointer; color: var(--accent); width: fit-content; }
.nmcard details ul { margin-top: 6px; display: grid; gap: 4px; padding-left: 18px; list-style: disc; color: var(--muted); }
.nmcard details p, .nmcard details ol { margin-top: 6px; }
.nmcard .keys { display: grid; gap: 8px; justify-items: start; padding-top: 10px; border-top: 1px solid var(--rule); }
.nmcard .keys > p:first-child strong { font-weight: 700; margin-right: 4px; }
.nmcard .keylist { display: grid; gap: 10px; width: 100%; }
.nmcard .keylist li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.nmcard .kname { overflow-wrap: anywhere; min-width: 0; }
.nmcard .kmeta { flex-basis: 100%; font-size: var(--fs-small); color: var(--muted); }
.nmcard .keys .confirm { display: grid; gap: 8px; width: 100%; }
.cost { padding: 6px var(--card-pad) 16px; display: grid; gap: 10px; }
.cost .tbl-wrap { overflow-x: auto; }
.cost table { width: 100%; border-collapse: collapse; font-size: 14px; }
.cost th, .cost td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--rule); vertical-align: top; }
.cost td:first-child, .cost th:first-child { padding-left: 0; overflow-wrap: anywhere; }
.cost .num { text-align: right; white-space: nowrap; }
.cost thead th { font-size: var(--fs-small); font-weight: 400; color: var(--muted); }
.cost tfoot th, .cost tfoot td { font-weight: 700; border-bottom: 0; }
.cost tr.none-yet td { color: var(--muted); }
.spin { display: inline-block; width: 12px; height: 12px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (max-width: 640px) {
  .nmcard, .cost { padding-left: 16px; padding-right: 16px; }
  .nmcard .field-row > * { flex: 1 1 100%; max-width: none; }
  .btn { min-height: 44px; }
  .nmcard .field-row input, .nmcard .field-row select { height: 44px; }
  .nmcard .facts strong { display: block; }
}
`;

// Every form marked data-fetch and every link marked data-view is sent in
// place, asking for JSON; the <main> the server answers with is swapped in
// and the address stays as it is. Focus goes to the element the answer names
// (data-k), else to one marked data-autofocus. Requests go one at a time.
const SCRIPT = String.raw`
(function () {
  "use strict";
  var main = document.getElementById("screen");
  if (!main || !window.fetch) return;
  var busy = false;
  function swap(html, focusK) {
    main.innerHTML = html;
    var t = (focusK && main.querySelector('[data-k="' + focusK + '"]')) || main.querySelector("[data-autofocus]");
    if (t) t.focus({ preventScroll: true });
  }
  function say(text) {
    var part = main.querySelector('[data-part="banner"]');
    if (!part) return;
    var box = document.createElement("div");
    box.className = "banner warn";
    box.setAttribute("role", "alert");
    box.textContent = text;
    part.replaceChildren(box);
  }
  function send(url, init, el) {
    if (busy) return;
    busy = true;
    if (el) { el.setAttribute("aria-busy", "true"); if (el.tagName === "BUTTON") { el.disabled = true; el.insertAdjacentHTML("afterbegin", '<span class="spin" aria-hidden="true"></span> '); } }
    init.headers = { accept: "application/json" };
    init.credentials = "same-origin";
    fetch(url, init)
      .then(function (r) { if (!r.ok && r.status !== 400) throw new Error(String(r.status)); return r.json(); })
      .then(function (j) { busy = false; swap(j.main, j.focus); })
      .catch(function () {
        busy = false;
        if (el) { el.removeAttribute("aria-busy"); el.disabled = false; var s = el.querySelector && el.querySelector(".spin"); if (s) s.remove(); }
        say("Couldn't reach the app just now. Try again.");
      });
  }
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!main.contains(form) || !form.matches("form[data-fetch]")) return;
    e.preventDefault();
    var b = e.submitter || form.querySelector("[type=submit]");
    if (b && b.disabled) return;
    send(form.action, { method: "POST", body: new FormData(form) }, b);
  });
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[data-view]");
    if (!a || !main.contains(a) || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    send(a.href, { method: "GET" }, a);
  });
})();
`;

export function renderNodeMavenPage(state: CardState): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin · NodeMaven · Chief of staff</title>
<link rel="icon" href="data:,">
<style>${PAGE_STYLE}${CSS}</style>
</head>
<body>
<main class="screen" id="screen">
${renderMain(state)}
</main>
<script>${SCRIPT}</script>
</body>
</html>`;
}

export interface NodeMavenDeps extends ConnectDeps {
  userId: string;
  now: Date;
}

// Everything the card shows, read now: the condition (gate.ts), every extra
// key on the account and, with a state chosen and the app's key accepted, the
// cost; the states list only while the picker is open.
export async function readCardState(deps: NodeMavenDeps, view: View, flash: Flash): Promise<CardState> {
  const gate = await readGate(deps);
  const state: CardState = { ...gate, readAt: deps.now.toISOString(), view, flash };
  const link = gate.link;
  if (!link) return state;
  const picking = !link.state || view.changeState;
  const keyOk = gate.stop?.kind !== "key_refused";
  const [states, cost, keys] = await Promise.all([
    picking ? readIndianStates(link.appKey.secret, deps.fetcher) : undefined,
    link.state && keyOk ? readProxyCost(deps, link, deps.now) : undefined,
    readApiKeys(link.appKey.secret, deps.fetcher),
  ]);
  if (states) state.states = states.ok ? states.value : states.refusal.message;
  if (cost) state.cost = cost;
  state.keys = keys.ok ? keys.value : keys.refusal.message;
  return state;
}

const ROUTE = new RegExp(`^${ADMIN_NODEMAVEN_PATH}(?:/(connect|state|disconnect|revoke-all))?$`);
export const isNodeMavenPath = (pathname: string): boolean => ROUTE.test(pathname);

const FLASH_COOKIE = "cos_nodemaven_flash";

function encodeFlash(flash: Flash): string {
  const bytes = new TextEncoder().encode(JSON.stringify(flash));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function readFlash(request: Request): Flash | undefined {
  const raw = (request.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${FLASH_COOKIE}=`))?.slice(FLASH_COOKIE.length + 1);
  if (!raw) return undefined;
  try {
    const bin = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    const f = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))) as Flash;
    return {
      ...(typeof f.problem === "string" ? { problem: f.problem.slice(0, 500) } : {}),
      ...(typeof f.details === "string" ? { details: f.details.slice(0, 1000) } : {}),
      ...(f.openNodeMaven === true ? { openNodeMaven: true as const } : {}),
      ...(typeof f.said === "string" ? { said: f.said.slice(0, 500) } : {}),
    };
  } catch {
    return undefined;
  }
}

const flashCookie = (flash: Flash | undefined): string =>
  flash && Object.keys(flash).length
    ? `${FLASH_COOKIE}=${encodeFlash(flash)}; Path=${ADMIN_NODEMAVEN_PATH}; Max-Age=300; HttpOnly; Secure; SameSite=Lax`
    : `${FLASH_COOKIE}=; Path=${ADMIN_NODEMAVEN_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export async function handleNodeMaven(request: Request, deps: NodeMavenDeps): Promise<Response> {
  const url = new URL(request.url);
  const [, verb] = ROUTE.exec(url.pathname) ?? [];
  const wantsJson = (request.headers.get("accept") ?? "").includes("application/json");

  const show = async (view: View, flash: Flash, extra: { focus?: string; status?: number; clearFlash?: boolean } = {}): Promise<Response> => {
    const state = await readCardState(deps, view, flash);
    if (wantsJson) {
      return new Response(JSON.stringify({ main: renderMain(state), view: viewQuery(view), ...(extra.focus ? { focus: extra.focus } : {}) }), {
        status: extra.status ?? 200,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (extra.clearFlash) headers.append("set-cookie", flashCookie(undefined));
    return new Response(renderNodeMavenPage(state), { status: extra.status ?? 200, headers });
  };
  // After a change: in place, the resulting view; without the script, a
  // redirect to it, the flash in its cookie.
  const done = (view: View, flash: Flash, focus?: string, status = 200): Promise<Response> | Response => {
    if (wantsJson) return show(view, flash, { ...(focus ? { focus } : {}), status });
    const headers = new Headers({ location: `${url.origin}${viewHref(view)}` });
    headers.append("set-cookie", flashCookie(flash));
    return new Response(null, { status: 303, headers });
  };

  if (!verb) {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const flash = wantsJson ? undefined : readFlash(request);
    return show(parseView(url.searchParams), flash ?? {}, { clearFlash: flash !== undefined });
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  // A form posted from another site is refused.
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
  const form = await request.formData();
  const field = (name: string) => {
    const v = form.get(name);
    return typeof v === "string" ? v : "";
  };

  switch (verb) {
    case "connect": {
      const outcome = await connectNodeMaven(deps, deps.userId, field("api_key"), deps.now);
      if ("problem" in outcome) return done({}, { problem: outcome.problem, ...(outcome.details ? { details: outcome.details } : {}) }, "key", 400);
      return done({}, { said: "Connected. The app made its own key at NodeMaven and did not keep yours. Now choose your state." }, "state");
    }
    case "state": {
      const outcome = await chooseState(deps, field("state").slice(0, 100), deps.now);
      if ("problem" in outcome) return done({ changeState: true }, { problem: outcome.problem, ...(outcome.details ? { details: outcome.details } : {}) }, "state", 400);
      return done({}, { said: `Every session now goes to ${outcome.state!.name}.` }, "change");
    }
    case "disconnect": {
      const switching = field("then") === "connect";
      const outcome = await disconnectNodeMaven(deps);
      if ("problem" in outcome) return done({ confirm: switching ? "switch" : "disconnect" }, { problem: outcome.problem, ...(outcome.details ? { details: outcome.details } : {}), ...(outcome.openNodeMaven ? { openNodeMaven: true } : {}) }, undefined, 400);
      const key = outcome.alreadyGone ? "NodeMaven no longer knew the app's key, so there was nothing to revoke." : "The app's key is revoked at NodeMaven.";
      return done({}, { said: switching ? `Disconnected. ${key} Paste the other account's API key.` : `Disconnected. ${key}` }, "key");
    }
    case "revoke-all": {
      // The owner's main key only when the card asked for it; used once, never echoed back.
      const outcome = await revokeEveryExtraKey(deps, form.has("owner_key") ? field("owner_key") : undefined);
      if ("problem" in outcome) {
        const flash = { problem: outcome.problem, ...(outcome.details ? { details: outcome.details } : {}) };
        return outcome.askOwnerKey ? done({ confirm: "revoke-all-key" }, flash, "owner-key", 400) : done({ confirm: "revoke-all" }, flash, undefined, 400);
      }
      const n = outcome.revoked;
      const count = n !== undefined ? ` (${n} ${n === 1 ? "key" : "keys"})` : "";
      return done({}, { said: `Every extra key on your NodeMaven account is revoked, the app's included${count}. Paste your main API key to connect again.` }, "key");
    }
  }
  return new Response(null, { status: 404 });
}
