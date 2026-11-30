// The Admin pages the owner moves between, in the order of their tabs:
// Runs, Users, NodeMaven (AKS-176). Each of those pages shows this one tab
// line by its title (under it on Runs and Users, in the title row on
// NodeMaven), so any of them is one tap from the others, and
// `/chief-of-staff/admin` itself opens the first (index.ts).
//
//   adminTabs(path) -> HTML   the tab line, the page at `path` marked current

import { ADMIN_NODEMAVEN_PATH, ADMIN_USERS_PATH, REPLY_CONTROL_PATH } from "./paths";

export const ADMIN_TABS: readonly { label: string; href: string }[] = [
  { label: "Runs", href: REPLY_CONTROL_PATH },
  { label: "Users", href: ADMIN_USERS_PATH },
  { label: "NodeMaven", href: ADMIN_NODEMAVEN_PATH },
];

export function adminTabs(path: string): string {
  return `<nav class="subtabs" aria-label="Admin">${ADMIN_TABS.map((t) =>
    t.href === path ? `<span class="on" aria-current="page">${t.label}</span>` : `<a href="${t.href}">${t.label}</a>`,
  ).join("")}</nav>`;
}
