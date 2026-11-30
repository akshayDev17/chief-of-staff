// The Admin heading row (AKS-176, AKS-178): the page's title, then the
// Runs, Users and NodeMaven tabs, each one tap from the others, the page it
// is on marked current and not a link; one look and page width on all three.
import { describe, expect, it } from "vitest";
import { adminHead } from "../src/admin-tabs";
import { renderMain } from "../src/nodemaven/page";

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

  it("opens the NodeMaven card's main, so the in-page swap keeps it", () => {
    expect(renderMain({ view: {}, flash: {} }).startsWith(adminHead("Admin · NodeMaven", "/chief-of-staff/admin/nodemaven"))).toBe(true);
  });
});
