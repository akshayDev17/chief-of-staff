// The Admin heading row (AKS-176, AKS-178): the page's title, then the
// Runs, Users and NodeMaven tabs, each one tap from the others, the page it
// is on marked current and not a link; one look and page width on all three.
import { describe, expect, it } from "vitest";
import { adminHead } from "../src/admin-tabs";
import { renderMain, renderNodeMavenPage } from "../src/nodemaven/page";
import { TAB_PRERENDER, TITLE_ROW_STYLE } from "../src/providers/page-style";

describe("the Admin heading row", () => {
  it("links every Admin page but the current one, in the order Runs, Users, NodeMaven", () => {
    expect(adminHead("Admin · NodeMaven", "/chief-of-staff/admin/nodemaven")).toBe(
      `<div class="title-row"><h1>Admin · NodeMaven</h1><nav class="subtabs" aria-label="Admin"><a href="/chief-of-staff/admin/runs">Runs</a><a href="/chief-of-staff/admin/users">Users</a><span class="on" aria-current="page">NodeMaven</span></nav></div>`,
    );
  });

  it("links all three from a page that is none of them, such as one run's page", () => {
    expect(adminHead("Admin · Runs", "")).not.toContain("aria-current");
    expect(adminHead("Admin · Runs", "").match(/<a href=/g)).toHaveLength(3);
  });

  it("opens the NodeMaven card's main, so the in-page swap keeps it, and the page has the cross-page switch", () => {
    expect(renderMain({ view: {}, flash: {} }).startsWith(adminHead("Admin · NodeMaven", "/chief-of-staff/admin/nodemaven"))).toBe(true);
    const html = renderNodeMavenPage({ view: {}, flash: {} });
    expect(html).toContain("@view-transition { navigation: auto; }");
    expect(html).toContain(TAB_PRERENDER);
  });

  it("draws Runs and Users on the Models sheet's ground and row, with the cross-page switch", () => {
    expect(TITLE_ROW_STYLE).toContain("body { background: var(--ground); }");
    expect(TITLE_ROW_STYLE).toContain(".title-row { view-transition-name: title-row; }");
    expect(TITLE_ROW_STYLE).toContain(".subtabs .on { view-transition-name: tab-on; }");
  });

  it("prerenders a tab only once it is pressed, never on hover alone", () => {
    expect(JSON.parse(TAB_PRERENDER.replace(/^<script type="speculationrules">|<\/script>$/g, ""))).toEqual({
      prerender: [{ where: { selector_matches: ".subtabs a" }, eagerness: "conservative" }],
    });
  });
});
