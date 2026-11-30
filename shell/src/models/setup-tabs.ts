// Models › Setup's three screens, in the order of their tabs, which is also
// the setup checklist's order (design-v3 11.6: provider and models, then the
// budget) and the order of each screen's Next button (the owner,
// 2026-11-27). Every screen's tab line and its Next button come from this one
// list, so the two cannot drift apart.
//
//   modelsHead(on) -> HTML         the Models heading row, its two tabs Setup and Usage
//   setupTabsLine(path) -> HTML    the tab line, the current screen in bold
//   nextAction(path, cls) -> HTML  "Next: <the next screen>"
//
// After the last screen comes the checklist's next item, Connect Gmail (item
// 6, on Job application settings), which is not built yet: the last screen
// has no Next until it is (no button that leads nowhere).

import { BUDGETS_PATH, PROVIDERS_PATH, TASK_MODELS_PATH, USAGE_PATH } from "../paths";
import { tabHead, type Tab } from "../providers/page-style";

export interface SetupTab {
  // The tab's own label.
  label: string;
  // How a Next button names it: "Next: <nextName>".
  nextName: string;
  href: string;
}

export const SETUP_TABS: readonly SetupTab[] = [
  { label: "Providers and models", nextName: "providers and models", href: PROVIDERS_PATH },
  { label: "Budgets", nextName: "budgets", href: BUDGETS_PATH },
  { label: "Model for each task", nextName: "the model for each task", href: TASK_MODELS_PATH },
];

// The Models tab has exactly two sub-tabs (design-v3 10.1, the owner,
// 2026-11-24: "within models, create 2 sub tabs: setup and usage."), in the
// app's one heading row (tabHead, AKS-178). Setup opens its first screen.
const MODELS_TABS: readonly Tab[] = [
  { label: "Setup", href: SETUP_TABS[0]!.href },
  { label: "Usage", href: USAGE_PATH },
];

export const modelsHead = (on: "setup" | "usage"): string => tabHead("Models", "Models", MODELS_TABS, MODELS_TABS[on === "setup" ? 0 : 1]!.href);

export function setupTabsLine(path: string): string {
  return `<nav class="small setup-tabs" aria-label="Models setup" style="margin:-4px 0 10px">${SETUP_TABS.map((t) =>
    t.href === path ? `<strong aria-current="page">${t.label}</strong>` : `<a href="${t.href}">${t.label}</a>`,
  ).join(" · ")}</nav>`;
}

// The Next button of the screen at `path`: the next tab; after the last one,
// none while the checklist's next item is not built.
export function nextAction(path: string, cls = "btn"): string {
  const at = SETUP_TABS.findIndex((t) => t.href === path);
  const next = SETUP_TABS[at + 1];
  return next ? `<a class="${cls}" href="${next.href}" data-next>Next: ${next.nextName}</a>` : "";
}
