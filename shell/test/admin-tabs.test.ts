// The Admin tab line (AKS-176): Runs, Users and NodeMaven, each one tap
// from the others, the page it is on marked current and not a link.
import { describe, expect, it } from "vitest";
import { adminTabs } from "../src/admin-tabs";
import { renderMain } from "../src/nodemaven/page";

describe("the Admin tab line", () => {
  it("links every Admin page but the current one, in the order Runs, Users, NodeMaven", () => {
    expect(adminTabs("/chief-of-staff/admin/nodemaven")).toBe(
      `<nav class="subtabs" aria-label="Admin"><a href="/chief-of-staff/admin/runs">Runs</a><a href="/chief-of-staff/admin/users">Users</a><span class="on" aria-current="page">NodeMaven</span></nav>`,
    );
  });

  it("links all three from a page that is none of them, such as one run's page", () => {
    expect(adminTabs("")).not.toContain("aria-current");
    expect(adminTabs("").match(/<a href=/g)).toHaveLength(3);
  });

  it("sits beside the NodeMaven card's title, so the in-page swap keeps it", () => {
    const main = renderMain({ view: {}, flash: {} });
    expect(main).toContain(`<div class="title-row"><h1>Admin · NodeMaven</h1><nav class="subtabs" aria-label="Admin"><a href="/chief-of-staff/admin/runs">Runs</a>`);
  });
});
