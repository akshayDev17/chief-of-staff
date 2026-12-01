import { parseSort, renderPriceTablePage } from "./prices/page";
import { readHostsWaiting, readWaitingHosts } from "./prices/host-reads";
import { readOutputBounds } from "./prices/output-bounds";
import { refreshPrices } from "./prices/refresh";
import { readStrength } from "./prices/strength";
import { currentSnapshot, readSnapshotRows, readStoredCatalog, recentAlerts } from "./prices/store";
import { accessDenied, readAccessIdentity } from "./access";
import { readAppOrigin } from "./app-config";
import { readProviderPlugins, type ProvidersEnv } from "./providers/index";
import { vaultSecrets } from "./providers/secrets";
import { handleProviders, isProvidersPath } from "./providers/page";
import { handleTaskModels, isTaskModelsPath } from "./models/picker-page";
import { handleBudgets } from "./proxy/budgets-page";
import { handleUsage, isUsagePath } from "./models/usage-page";
import { ADD_MODEL_PATH, ADMIN_PATH, BUDGETS_PATH, HEALTH_PATH, isAppPath, isHomePath, PRICE_TABLE_PATH, PROVIDERS_PATH, REPLY_CONTROL_PATH, STORAGE_CHECK_PATH } from "./paths";
import { userFromAccess } from "./users";
import type { Chief } from "./objects/chief";
import type { Owner } from "./objects/owner";
import { runObjectName, type Run } from "./objects/run";
import { handleStorageCheck } from "./objects/storage-check";
import { handleReplyControl } from "./objects/reply-control";
import { takeRoutedMail } from "./mail/routed";
import { checkInRunObject, runNextImageCheck } from "./agent/image-checks";
import { ACCEPTED_SEAMS } from "./agent/seam";
import { endUnspokenRuns, UNSPOKEN_RUN_ENDED } from "./agent/unspoken-runs";
import { HOST_READ_CRON } from "./crons";
import { endStrandedContainerRuns } from "./meter/container-runs";
import { handlePlatformUsage, isPlatformUsagePath } from "./meter/platform-usage-page";
import { handleAdminUsers, isAdminUsersPath } from "./meter/admin-users-page";
import { checkDueCalls } from "./proxy/checks";
import { handleUsageCheck, isUsageCheckPath } from "./agent/usage-check";
import { handleNodeMaven, isNodeMavenPath } from "./nodemaven/page";
import { vaultItems } from "./vault";
import { DEPLOYMENT_LABEL, markDeployment } from "./deployment-mark";

// The Durable Object classes, declared in wrangler.jsonc's `exports` map.
export { Chief } from "./objects/chief";
export { Owner } from "./objects/owner";
export { Run } from "./objects/run";

// The five names a run's container reaches (src/agent/names.ts): each `Run`
// object binds them to its container through `ctx.exports`.
export { FilesCos, HubCos, ModelsCos, SessionsCos, VaultCos } from "./agent/cos";

// Variables and secrets the Worker reads besides Access's: APP_ORIGIN (in
// wrangler.jsonc "vars"), VAULT_KEY (secret: the vault key, which seals
// the key OpenRouter issues each user; src/providers/secrets.ts; see
// src/providers/README.md), and CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID below.
export interface Env extends ProvidersEnv {
  // Cloudflare Access team domain, `<team>.cloudflareaccess.com` (as the
  // portfolio-app tool writes it) or `https://<team>.cloudflareaccess.com`.
  ACCESS_TEAM_DOMAIN?: string;
  // The Access application's AUD tag.
  ACCESS_AUD?: string;
  DB: D1Database;
  // The Durable Objects (src/objects/README.md): each user's Chief, named by
  // the user's id; each run's Run, named by its user and run; the one Owner.
  CHIEF: DurableObjectNamespace<Chief>;
  RUN: DurableObjectNamespace<Run>;
  OWNER: DurableObjectNamespace<Owner>;
  // This Worker version's id and tag, recorded on each live image check.
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  // Admin · Users' read of Cloudflare's own Containers usage
  // (src/meter/cloudflare-usage.ts): the read-only Analytics token (secret,
  // Account Analytics: Read only), sent only in that read's Authorization
  // header, and the account id, which each release passes from the
  // production environment's CLOUDFLARE_ACCOUNT_ID.
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  // Whose each of the account's container applications is, as each release
  // reads it (scripts/container-applications.mjs): `<id>=this|sandbox`
  // pairs, so Admin · Users sets the meter beside this app's own containers
  // and shows the sandbox's on its own line (README "The sandbox").
  CONTAINER_APPLICATIONS?: string;
}

const json =(body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // The route `<domain>/chief-of-staff*` also matches sibling paths such as
    // `/chief-of-staff.html`; they are the origin's, passed on untouched (a
    // Worker's subrequest to its own zone goes to the origin, not back here).
    if (!isAppPath(new URL(request.url).pathname)) return fetch(request);
    // Every page the sandbox serves says so; the real app's are untouched
    // (src/deployment-mark.ts).
    return markDeployment(await answerAppRequest(request, env));
  },

  // Two Cron Triggers (wrangler.jsonc): the daily refresh, and every minute
  // one batch of any hosts the current snapshot's figures still wait for
  // (src/prices/host-reads.ts), or, the first minute after a release that
  // changes the figure rules, a fresh snapshot with those figures left
  // waiting, which reads once and does nothing when none wait; the oldest live image check a pipeline asked for
  // (src/agent/image-checks.ts), which also does nothing when none waits;
  // the meter's sweep of container runs a step left open
  // (src/meter/container-runs.ts), one read of the open rows and nothing
  // more when none is open; and the model calls whose check against
  // OpenRouter's own record is due (src/proxy/checks.ts), one D1 read when
  // none is. In the sandbox only, the runs on a kept tag this Worker does
  // not speak are ended (src/agent/unspoken-runs.ts, ADR-019.5): only the
  // sandbox's Worker has a deployment label (src/deployment-mark.ts; its
  // config is refused without one), so the real app makes no such read.
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const now = new Date(controller.scheduledTime);
    if (controller.cron === HOST_READ_CRON) {
      const [hosts, check, sweep, calls, unspoken] = await Promise.allSettled([
        readWaitingHosts({ db: env.DB, fetcher: fetch, now }),
        runNextImageCheck(env.DB, () => new Date(), checkInRunObject(env.RUN), { id: env.CF_VERSION_METADATA?.id, tag: env.CF_VERSION_METADATA?.tag }),
        endStrandedContainerRuns(env.DB, (open) => env.RUN.getByName(runObjectName(open.userId, open.runId)).endStrandedContainerRun(open.id)),
        checkDueCalls(env.DB, () => readProviderPlugins(env, env.DB), now),
        DEPLOYMENT_LABEL ? endUnspokenRuns(env.DB, ACCEPTED_SEAMS, (run) => env.RUN.getByName(runObjectName(run.userId, run.runId)).abandon(run, UNSPOKEN_RUN_ENDED)) : undefined,
      ]);
      if (hosts.status === "fulfilled" && hosts.value) console.log(`host read: ${JSON.stringify(hosts.value)}`);
      if (check.status === "fulfilled" && check.value) console.log(`image check: ${JSON.stringify(check.value)}`);
      if (sweep.status === "fulfilled" && sweep.value && (sweep.value.ended.length || sweep.value.failed.length)) console.log(`container run sweep: ${JSON.stringify(sweep.value)}`);
      if (calls.status === "fulfilled" && calls.value.checked) console.log(`call checks: ${JSON.stringify(calls.value)}`);
      if (unspoken.status === "fulfilled" && unspoken.value && (unspoken.value.ended.length || unspoken.value.failed.length)) console.log(`unspoken runs: ${JSON.stringify(unspoken.value)}`);
      // Each runs whatever the others did; a failure still fails the tick.
      const failed = [hosts, check, sweep, calls, unspoken].find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      return;
    }
    // Another refresh holding the lease (Refresh model list, or the
    // every-minute run's after a release) is reading the list already.
    const refreshed = await refreshPrices({ db: env.DB, fetcher: fetch, now, daily: true });
    console.log(refreshed.busy ? "price refresh: another refresh is running, so this one read nothing" : `price refresh: ${JSON.stringify(refreshed.results)}`);
  },

  // Mail sent to an address the app owns, which Cloudflare Email Routing
  // hands to this Worker (src/mail/routed.ts): it wakes the address's user's
  // waiting run that expects it, or is dropped unstored.
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await takeRoutedMail(message, env);
  },
} satisfies ExportedHandler<Env>;

// A request under the app's prefix, answered.
async function answerAppRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  // No path under the prefix is served without the owner's sign-in.
  const claims = await readAccessIdentity(request, env);
  if (!claims) return accessDenied();
  if (url.pathname === HEALTH_PATH && request.method === "GET") {
    return json({ status: "ok" });
  }
  // The app's home. The only screens so far are Models › Setup, so it
  // opens the first of them until the dashboard has a home screen.
  if (isHomePath(url.pathname) && request.method === "GET") {
    return Response.redirect(`${url.origin}${PROVIDERS_PATH}`, 302);
  }
  // Admin's own address opens its first tab, Admin · Runs (admin-tabs.ts),
  // whose heading row's tabs reach the other Admin pages (AKS-176).
  if ((url.pathname === ADMIN_PATH || url.pathname === `${ADMIN_PATH}/`) && request.method === "GET") {
    return Response.redirect(`${url.origin}${REPLY_CONTROL_PATH}`, 302);
  }
  // The signed-in user's own budgets; a token naming no person is refused.
  if (url.pathname === BUDGETS_PATH && (request.method === "GET" || request.method === "POST")) {
    const now = new Date();
    const user = await userFromAccess(env.DB, claims, now);
    if (!user) return accessDenied();
    return handleBudgets(request, env.DB, user.id, now, { secrets: vaultSecrets(env.DB, env), plugins: await readProviderPlugins(env, env.DB) });
  }
  // Models › Setup › Providers, for the signed-in user. Access lets only
  // the owner in until invitations bring friends (T45), so every viewer
  // is the owner for now.
  if (isProvidersPath(url.pathname)) {
    const now = new Date();
    const user = await userFromAccess(env.DB, claims, now);
    if (!user) return accessDenied();
    return handleProviders(request, {
      db: env.DB,
      plugins: await readProviderPlugins(env, env.DB),
      readPlugins: () => readProviderPlugins(env, env.DB),
      secrets: vaultSecrets(env.DB, env),
      userId: user.id,
      viewer: "owner",
      appOrigin: readAppOrigin(env),
      now,
    });
  }
  // The old Models › Setup › Add a model page: models are chosen on each
  // provider's Connect screen now, so it leads there.
  if (url.pathname === ADD_MODEL_PATH && request.method === "GET") {
    const provider = url.searchParams.get("provider");
    return Response.redirect(`${url.origin}${PROVIDERS_PATH}${provider && /^[a-z]+$/.test(provider) ? `?provider=${provider}` : ""}`, 303);
  }
  // Models › Setup › Model for each task, for the signed-in user (T18);
  // every viewer is the owner until invitations bring friends (T45).
  if (isTaskModelsPath(url.pathname)) {
    const now = new Date();
    const user = await userFromAccess(env.DB, claims, now);
    if (!user) return accessDenied();
    return handleTaskModels(request, { db: env.DB, plugins: await readProviderPlugins(env, env.DB), userId: user.id, viewer: "owner", now });
  }
  // Models › Usage, for the signed-in user: the month's OpenRouter spend
  // against the budget, per model and per task, from the ledger.
  if (isUsagePath(url.pathname) && request.method === "GET") {
    const now = new Date();
    const user = await userFromAccess(env.DB, claims, now);
    if (!user) return accessDenied();
    return handleUsage({ db: env.DB, userId: user.id, now, secrets: vaultSecrets(env.DB, env), plugins: await readProviderPlugins(env, env.DB) });
  }
  // Platform Usage, the owner's own tab: the signed-in user's owner-cost
  // meter (T23). Every viewer is the owner until invitations bring
  // friends (T45), who never get this tab.
  if (isPlatformUsagePath(url.pathname) && request.method === "GET") {
    const now = new Date();
    const user = await userFromAccess(env.DB, claims, now);
    if (!user) return accessDenied();
    return handlePlatformUsage({ db: env.DB, userId: user.id, now });
  }
  // Owner only, behind the Access check above: Admin · Users' meter
  // readout, every account's owner-cost meter and their total (T23),
  // beside Cloudflare's own figures for the month.
  if (isAdminUsersPath(url.pathname) && request.method === "GET") {
    const now = new Date();
    const user = await userFromAccess(env.DB, claims, now);
    if (!user) return accessDenied();
    return handleAdminUsers({
      db: env.DB,
      viewerId: user.id,
      now,
      cloudflare: { token: env.CF_ANALYTICS_TOKEN, accountId: env.CF_ACCOUNT_ID, fetcher: fetch },
      applications: env.CONTAINER_APPLICATIONS,
    });
  }
  // Owner only, behind the Access check above: Admin · NodeMaven (T28),
  // the owner's NodeMaven connection, its state, traffic and proxy cost,
  // the app's own NodeMaven key in the signed-in owner's vault.
  if (isNodeMavenPath(url.pathname)) {
    const now = new Date();
    const user = await userFromAccess(env.DB, claims, now);
    if (!user) return accessDenied();
    return handleNodeMaven(request, { db: env.DB, vault: vaultItems(env.DB, env), userId: user.id, now });
  }
  // Owner only, behind the Access check above: M3 step 10 on the deployed
  // Worker, on a made-up test user's own Run object (T21).
  if (url.pathname === STORAGE_CHECK_PATH) {
    return handleStorageCheck(request, env);
  }
  // Owner only, behind the Access check above: M3's reply control (T22),
  // the signed-in user's own proof runs, their answers and their records.
  if (url.pathname === REPLY_CONTROL_PATH) {
    const user = await userFromAccess(env.DB, claims, new Date());
    if (!user) return accessDenied();
    return handleReplyControl(request, env, { userId: user.id });
  }
  // Owner only, behind the Access check above: M3 step 12, a usage check
  // run for the signed-in user, its calls on their own OpenRouter key (T118).
  if (isUsageCheckPath(url.pathname)) {
    const user = await userFromAccess(env.DB, claims, new Date());
    if (!user) return accessDenied();
    return handleUsageCheck(request, { DB: env.DB, CHIEF: env.CHIEF, RUN: env.RUN, plugins: () => readProviderPlugins(env, env.DB) }, user.id);
  }
  // Owner only: behind the Cloudflare Access check above (T15).
  if (url.pathname === PRICE_TABLE_PATH && request.method === "GET") {
    const snapshot = await currentSnapshot(env.DB);
    const rows = snapshot ? await readSnapshotRows(env.DB, snapshot.id) : [];
    const catalog = snapshot ? await readStoredCatalog(env.DB, snapshot.id) : undefined;
    const html = renderPriceTablePage({
      snapshot,
      rows,
      alerts: await recentAlerts(env.DB),
      sort: parseSort(url.searchParams),
      strength: await readStrength(env.DB, snapshot, { rows, ...(catalog ? { catalog } : {}) }),
      hosts: await readHostsWaiting(env.DB),
      outputBounds: await readOutputBounds(env.DB),
    });
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  return json({ error: "not found" }, 404);
}
