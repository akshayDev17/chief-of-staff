// The Admin pages the owner moves between, in the order of their tabs:
// Runs, Users, NodeMaven (AKS-176). Each of those pages opens with this one
// heading row, its title on the left and the tab line on the right: Models'
// own Setup / Usage row and page width, from the one sheet that draws them
// (providers/page-style.ts), so the row stays put going from tab to tab
// (AKS-178). NodeMaven is on that sheet; Runs and Users, on prices/page.ts's,
// add its TITLE_ROW_STYLE. `/chief-of-staff/admin` itself opens the first tab
// (index.ts).
//
//   adminHead(title, path) -> HTML   the heading row, the page at `path` marked current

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
  return `<div class="title-row"><h1>${title}</h1><nav class="subtabs" aria-label="Admin">${tabs}</nav></div>`;
}
