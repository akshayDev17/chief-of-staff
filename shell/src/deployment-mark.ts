// Which deployment a page belongs to, on the page itself (T120, AKS-175).
// The sandbox (README "The sandbox") runs the same code as the real app, so
// without a mark its pages look identical. Every HTML page the sandbox serves
// gets a banner at the top of its body and its label before its title
// ("Sandbox · Models · Providers · Chief of staff"); the real app's pages are
// served untouched.
//
//   markDeployment(response, label) -> response   pure apart from the stream it rewrites
//
// The label is the deployment's, written into the Worker when it is built:
// `define.COS_DEPLOYMENT_LABEL`, empty in wrangler.jsonc (the real app),
// "Sandbox" in wrangler.sandbox.jsonc. One rewrite of every HTML response,
// so every page, a page added later included, carries it, and none can
// forget it. JSON answers (a page's in-place updates, which replace only its
// <main>) are left as they are: the banner sits outside <main>.

declare const COS_DEPLOYMENT_LABEL: string;
export const DEPLOYMENT_LABEL = COS_DEPLOYMENT_LABEL;

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The banner: one short line, pinned to the top while the page scrolls, in
// colours that read the same in light and dark mode.
export const deploymentBanner = (label: string): string =>
  `<div role="note" data-deployment="${escapeHtml(label)}" style="position:sticky;top:0;z-index:1000;margin:0;padding:6px 16px;background:#b45309;color:#ffffff;font:600 13px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif;letter-spacing:.02em;text-align:center">${escapeHtml(label)} · not the real app</div>`;

export function markDeployment(response: Response, label: string = DEPLOYMENT_LABEL): Response {
  if (!label.trim()) return response;
  if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response;
  return new HTMLRewriter()
    .on("title", { element: (title) => void title.prepend(`${label} · `) })
    .on("body", { element: (body) => void body.prepend(deploymentBanner(label), { html: true }) })
    .transform(response);
}
