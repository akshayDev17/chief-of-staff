// The Admin pages the owner moves between, in the order of their tabs:
// Runs, Users, NodeMaven (AKS-176). Each of those pages opens with the app's
// one heading row (providers/page-style.ts tabHead, AKS-178), the same as
// Models', so the row stays put going from tab to tab: the heading is
// "Admin" on every tab, as Models' is "Models", and only the white tab says
// which page this is. NodeMaven is on that sheet; Runs and Users, on
// prices/page.ts's, add its TITLE_ROW_STYLE. `/chief-of-staff/admin` itself
// opens the first tab (index.ts).
//
//   adminHead(path) -> HTML   the heading row, the page at `path` marked current

import { ADMIN_NODEMAVEN_PATH, ADMIN_USERS_PATH, REPLY_CONTROL_PATH } from "./paths";
import { tabHead, type Tab } from "./providers/page-style";

export const ADMIN_TABS: readonly Tab[] = [
  { label: "Runs", href: REPLY_CONTROL_PATH },
  { label: "Users", href: ADMIN_USERS_PATH },
  { label: "NodeMaven", href: ADMIN_NODEMAVEN_PATH },
];

export const adminHead = (path: string): string => tabHead("Admin", "Admin", ADMIN_TABS, path);
