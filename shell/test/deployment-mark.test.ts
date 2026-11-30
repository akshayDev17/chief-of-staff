// Which deployment a page belongs to, on the page (src/deployment-mark.ts,
// AKS-175): the sandbox's pages carry a banner and a "Sandbox · " title
// prefix, its JSON answers do not change, and the real app's pages, served
// here with wrangler.jsonc's empty COS_DEPLOYMENT_LABEL, carry neither. That
// the deployed sandbox shows it is checked live (README "The sandbox").
import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { clearAccessKeyCache } from "../src/access";
import { DEPLOYMENT_LABEL, deploymentBanner, markDeployment } from "../src/deployment-mark";
import { PRICE_TABLE_PATH } from "../src/paths";
import { ENV, generateKey, serveCerts, signToken, type TestKey } from "./access-fixture";

const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Models · Providers · Chief of staff</title></head>
<body>
<main class="screen"><h1>Models · Providers</h1></main>
</body>
</html>`;
const html = (body = PAGE) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

describe("the sandbox's mark on a page", () => {
  it("puts the label before the title and the banner first in the body, and keeps the rest", async () => {
    const marked = await markDeployment(html(), "Sandbox").text();
    expect(marked).toContain("<title>Sandbox · Models · Providers · Chief of staff</title>");
    expect(marked).toContain(`<body>${deploymentBanner("Sandbox")}\n<main class="screen"><h1>Models · Providers</h1></main>`);
    expect(deploymentBanner("Sandbox")).toContain(">Sandbox · not the real app</div>");
  });

  it("leaves a JSON answer as it is: a page's in-place update replaces only its <main>", async () => {
    const answer = Response.json({ main: "<main>…</main>" });
    expect(markDeployment(answer, "Sandbox")).toBe(answer);
  });

  it("escapes the label", async () => {
    const marked = await markDeployment(html(), "<b>x</b>").text();
    expect(marked).toContain("<title>&lt;b&gt;x&lt;/b&gt; · Models");
    expect(marked).not.toContain("<b>x</b>");
  });

  it("is nothing without a label", () => {
    const page = html();
    expect(markDeployment(page, "")).toBe(page);
    expect(markDeployment(page, "  ")).toBe(page);
  });
});

describe("the real app's pages", () => {
  let accessKey: TestKey;
  beforeAll(async () => {
    accessKey = await generateKey("kid-deployment-mark");
  });
  beforeEach(() => clearAccessKeyCache());
  afterEach(() => vi.restoreAllMocks());

  it("carry no deployment mark: wrangler.jsonc's label is empty", async () => {
    expect(DEPLOYMENT_LABEL).toBe("");
    serveCerts(() => [accessKey]);
    const response = await worker.fetch(
      new Request(`https://cos.example.com${PRICE_TABLE_PATH}`, { headers: { "cf-access-jwt-assertion": await signToken(accessKey) } }),
      { ...env, ...ENV },
    );
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain("<title>Admin · Price table · Chief of staff</title>");
    expect(page).not.toContain("data-deployment");
    expect(page).not.toContain("not the real app");
  });
});
