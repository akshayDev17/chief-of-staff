// The Admin pages the owner moves between, in the order of their tabs:
// Runs, Users, NodeMaven (AKS-176). Each of those pages opens with this one
// heading row, its title on the left and the tab line on the right, drawn
// the way Models draws its Setup / Usage row (providers/page-style.ts), on
// the same page width, so the row stays put going from tab to tab (AKS-178).
// `/chief-of-staff/admin` itself opens the first tab (index.ts).
//
//   adminHead(title, path) -> HTML   the heading row, the page at `path` marked current
//   ADMIN_HEAD_CSS                   its look and the page width, the same on every Admin page

import { ADMIN_NODEMAVEN_PATH, ADMIN_USERS_PATH, REPLY_CONTROL_PATH } from "./paths";

export const ADMIN_TABS: readonly { label: string; href: string }[] = [
  { label: "Runs", href: REPLY_CONTROL_PATH },
  { label: "Users", href: ADMIN_USERS_PATH },
  { label: "NodeMaven", href: ADMIN_NODEMAVEN_PATH },
];

export function adminHead(title: string, path: string): string {
  const tabs = ADMIN_TABS.map((t) =>
    t.href === path ? `<span class="on" aria-current="page">${t.label}</span>` : `<a href="${t.href}">${t.label}</a>`,
  ).join("");
  return `<div class="admin-head"><h1>${title}</h1><nav class="admin-tabs" aria-label="Admin">${tabs}</nav></div>`;
}

// Self-contained, so Runs and Users (prices/page.ts's sheet) and NodeMaven
// (providers/page-style.ts's sheet) draw it alike: the Models Setup / Usage
// segmented control's values, light and dark.
export const ADMIN_HEAD_CSS = `
:root { --admin-tabs-bg: #ecebe7; --admin-tabs-on: #ffffff; --admin-tabs-ink: #66615a; --admin-tabs-ink-on: #1d1b18; }
@media (prefers-color-scheme: dark) { :root { --admin-tabs-bg: #302e2a; --admin-tabs-on: #201f1c; --admin-tabs-ink: #a39d92; --admin-tabs-ink-on: #ece8e1; } }
.screen { max-width: 1200px; margin: 0 auto; padding: 32px 24px 96px; }
.admin-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin: 0; }
.admin-head h1 { font-size: 24px; line-height: 32px; font-weight: 700; margin: 0; }
.admin-tabs { display: inline-flex; background: var(--admin-tabs-bg); border-radius: 6px; padding: 3px; gap: 2px; }
.admin-tabs > span, .admin-tabs > a { padding: 4px 14px; border-radius: 4px; font-size: 13px; line-height: 20px; color: var(--admin-tabs-ink); text-decoration: none; }
.admin-tabs > .on { background: var(--admin-tabs-on); color: var(--admin-tabs-ink-on); }
.admin-tabs > a:hover { color: var(--admin-tabs-ink-on); }
.admin-tabs > a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 640px) { .screen { padding: 20px 16px 72px; } }
`;
