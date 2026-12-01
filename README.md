# chief-of-staff

An AI agent that runs a job search end to end: finds roles, fills applications and follows up.

The design is [docs/design-v3.md](docs/design-v3.md) and its decision records are in [docs/adr/](docs/adr/). Licensed under the [MIT licence](LICENSE).

## Layout

One directory per release unit (design-v3 ADR-017), each with its own lock
file and version, so a component's CI job sees only its own changes:

- `agent/`: the Python 3.13 agent, built on Google ADK, shipped as one
  container image that the shell's `Run` objects start on Cloudflare
  Containers by its version tag (see `agent/README.md`). Managed with
  [uv](https://docs.astral.sh/uv/) (version pinned by `required-version`);
  `uv.lock` pins every dependency to an exact version with hashes. Version in
  `agent/pyproject.toml`.
- `shell/`: the TypeScript Cloudflare Worker at `/chief-of-staff` (see
  "Cloudflare Access" below), with `GET /chief-of-staff/health`, the
  price table (see `shell/prices/README.md`), the model proxy with its
  usage ledger, the monthly budget and the per-user vault (see
  `shell/src/proxy/README.md`), and "Connect OpenRouter", the one provider:
  OpenRouter's own OAuth PKCE consent page issues the app a key tied to the
  user's own OpenRouter account, which goes straight into that user's vault
  (see `shell/src/providers/README.md`), with OpenRouter's model list on its
  Connect screen, the model for each task, and Models › Usage, the month's
  spend per model and per task (see `shell/src/models/README.md`).
  It keeps the owner-cost meter on every account: each run's container
  seconds by size, at Cloudflare's published prices, on Platform Usage and
  Admin · Users, where the total sits beside Cloudflare's own Containers
  usage for the month (see `shell/src/meter/README.md`).
  Admin · NodeMaven is the owner's NodeMaven card: Connect NodeMaven mints
  the app's own key from the owner's key, which is not kept; the state
  every session goes to; each user's own sub-user and session username;
  when NodeMaven can be used; and the proxy cost per user (see
  `shell/src/nodemaven/README.md`).
  It holds the Durable Objects: each user's `Chief` with the user's waiting
  list and LinkedIn account safety (one sitting at a time, the LinkedIn
  switch, each sitting's signals, the stop rule and the learning record,
  T26), each run's `Run` with the run's record, its ADK session and its
  waiting records, served to the run's container as `sessions.cos`, and the
  one `Owner`, each upgrading its own storage; a parked run resumes by itself
  in a new container on the image tag it started on when its answer, its
  mail or its timeout comes; and Admin · Runs, M3's reply control (see
  `shell/src/objects/README.md`). A mail from any source wakes the run
  waiting for it (`shell/src/mail/`); one source, Cloudflare Email Routing
  to the Worker's email handler, is built but not set up: no app address or
  Email Routing is configured in M3, and the live email check is M6 step 10,
  by the route T117 chooses. Each user's files go in
  R2 under that user's own prefix, sealed with that user's own key
  (`shell/src/files.ts`).
  D1 migrations are in `shell/migrations/`. Managed with
  npm 11 (pinned in `packageManager`); `package-lock.json` pins every
  dependency with integrity hashes. Version in `shell/package.json`.
- `testdata/persona/`: Morgan Sample, a made-up test persona with invented
  facts and a fake resume. The repository holds nothing about any real user.
- `testdata/seam/`: the seam's contract between the shell and the agent
  image, one directory per seam version, read by both sides' tests.

Later release units get their own directory when their ticket builds them.

Every install comes from a lock file: `make check` fails when `uv.lock` or
`package-lock.json` is out of date with its manifest (`uv lock --check`,
`uv sync --locked`, `npm ci`). After changing a dependency, run `uv lock` in
`agent/` or `npx npm@<packageManager version> install` in `shell/` and commit
the lock file.

## Development

The repository root has one test command and one check command for every
language in it:

```sh
make test    # runs each component's tests
make check   # runs each component's linters and type checks
```

Each component directory (`agent/` for Python, `shell/` for TypeScript) has its
own `Makefile` with `test` and `check` targets; the root targets run them for
every component directory that exists and skip one that does not yet exist.
`make test COMPONENTS=agent` runs one component; a named component without a
`Makefile` is skipped.

### Cloudflare Access

The app lives at `https://akshayprabhakant.com/chief-of-staff`: every page and
API path is under that one path (`shell/src/paths.ts`,
`BASE_PATH`), and `/chief-of-staff` itself is the app's home. The Worker's
one route is `akshayprabhakant.com/chief-of-staff*` (`shell/wrangler.jsonc`),
the only pattern that also matches `/chief-of-staff?<query>`. It matches
sibling paths too, such as `/chief-of-staff.html` or `/chief-of-staffx`: the
Worker passes each of those, and any other path that is neither
`/chief-of-staff` nor under `/chief-of-staff/`, to the origin untouched.

Until the site's own sign-in exists (T45, T47), the app sits behind
Cloudflare Access with one rule that allows only the owner's address (T15,
design-v3 section 10.3). Two parts:

- **The Access applications** are the owner's `portfolio-app` setup tool's
  (my-skills-package), the same tool that sets up every app on
  akshayprabhakant.com; this repository makes none. Its plan for this app:
  one application with the shared one-address sign-in policy on
  `akshayprabhakant.com/chief-of-staff` and
  `akshayprabhakant.com/chief-of-staff/*`. The second application the plan
  had, a Bypass policy on the app's former OpenID Connect issuer documents
  (`/chief-of-staff/oidc/...`), is no longer needed: the issuer was removed
  on 2026-11-27, and the owner may take it out of the tool's plan. The tool
  also puts the deploy secrets in the repository's GitHub environment
  `production` (below). So the
  deploy token needs no Access permission, and no address of the owner's is
  in this repository or its secrets.
- **The check in the Worker** (`shell/src/access.ts`), run first on every
  request under the prefix, HTTP and WebSocket upgrade alike. It reads the
  `Cf-Access-Jwt-Assertion` header only (a `CF_Authorization` cookie
  without the header is refused), verifies the RS256 signature against the team's keys at
  `<team domain>/cdn-cgi/access/certs` (cached; refetched on an unknown key
  id, at most every 30 seconds), and checks `iss`, `aud`, `exp` and `nbf`.
  Anything else, including a Worker without its configuration, gets a bare
  403. No path under the prefix is served without the owner's sign-in. The
  app's own OpenID Connect issuer, whose two documents were once served
  without a token for Bedrock, Vertex AI and Foundry, was removed with them
  on 2026-11-27: it was kept that day for a planned Connect Anthropic, then
  removed when the owner parked it ("ok, so lets not do the anthropic one
  just yet, lets get the openrouter one working at least").
  Configuration is two Worker variables set at deploy from the `production`
  environment: `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`, the bare host the
  tool writes, or the same with `https://`)
  and `ACCESS_AUD` (the AUD tag of the tool's sign-in application, not
  secret). The tool writes both there.

### Continuous integration

`.github/workflows/ci.yml` runs on every pull request. A component's check and
tests run only in that component's job, and only when that component's files
change (`agent/**`, `shell/**`, and `testdata/seam/**` for both) or the
shared `Makefile` or `ci.yml` change;
each component's build ticket adds its own filter and job. The agent job also
builds the image and runs it on an internal Docker network with no internet,
beside a stand-in for the five names (`make -C agent smoke`). The `ci` job runs
no commands of its own: it fails when a component job failed and passes when
a component job was skipped. Require the `ci` and `secret-scan` checks.
Third-party actions are pinned to full commit SHAs.

### Releasing the shell

The shell Worker is its own release unit with its own pipeline,
`.github/workflows/release-shell.yml` (design-v3 2.4, 8.4, ADR-017). On a
push to `main` that touches `shell/` or `testdata/seam/`, and for each new
agent image (below), it runs in the GitHub environment
`production`, where the `portfolio-app` tool (above) puts the secrets
`CLOUDFLARE_API_TOKEN` (the narrow deploy token, no Access permission) and
`CLOUDFLARE_ACCOUNT_ID` and the variables `ACCESS_AUD` and
`ACCESS_TEAM_DOMAIN`, and:

1. runs `make check test` in `shell/`, which applies every migration, in
   order, to a fresh local D1 holding only the made-up persona
   (`scripts/check-migrations.mjs`, seeded from `test/persona-seed.sql`);
2. stops there with a plain message naming the missing one while
   `CLOUDFLARE_API_TOKEN`, `ACCESS_AUD` or `ACCESS_TEAM_DOMAIN` is not set in
   that environment, and
   refuses while `wrangler.jsonc` has the placeholder database id;
3. lists the pending migrations and those among them that may change or
   remove data (anything but adding tables, indexes, views, columns or rows,
   and any upsert that updates existing rows; every `.sql` file wrangler would
   apply is checked, whatever its name; `src/release/migration-rules.ts`) and,
   when any is pending, records D1's restore bookmark with
   `wrangler d1 time-travel info chief-of-staff` in the run's summary
   (`scripts/release-migrations.mjs`); with no bookmark it stops;
4. runs `wrangler d1 migrations apply chief-of-staff --remote`; a failed file
   is rolled back by D1 and stops the release, so the Worker is not deployed;
   run for a new image, it then records that image as kept, on the schema
   just migrated (`node scripts/agent-images.mjs record`);
5. writes `wrangler.release.json`: `shell/wrangler.jsonc` with every kept
   agent image tag (`agent_images`, migration 0018) in the agent container's
   image map, each pinned by its registry digest
   (`node scripts/agent-images.mjs release-config`), so every Worker release
   still starts the previous image (below, "Releasing the agent image"). It
   stops the release when a kept tag speaks a seam version this Worker does
   not (`shell/src/agent/accepted-seams.json`);
6. deploys the Worker, with its route, as
   `wrangler deploy --config wrangler.release.json --tag shell-v<version>-<run>`
   (`shell/scripts/release-deploy.sh`; run for a new image, the tag is
   `shell-v<version>-<image tag>`),
   passing `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` as variables alongside the
   `APP_ORIGIN` in `shell/wrangler.jsonc`, and the environment's
   `CLOUDFLARE_ACCOUNT_ID` as `CF_ACCOUNT_ID`, the account whose Containers
   usage Admin · Users reads, and `CONTAINER_APPLICATIONS`, whose each of
   the account's container applications is (this app's, the sandbox's;
   `shell/scripts/container-applications.mjs`). When that list cannot be
   read, the release logs a warning and deploys without the variable, and
   Admin · Users says its figures are the whole account's. A deploy keeps
   the Worker's secrets but replaces its variables, so a variable set only
   in the Cloudflare dashboard is gone after the next release: set them in
   the `production` environment;
7. checks the current and the previous agent image tag live on the new
   version (`node scripts/agent-images.mjs check`, below), once an image is
   released, and counts only a check the new version ran, asking again while
   another version answers: the release's own proof that it still serves
   the previous image;
8. creates a GitHub release with that tag naming the migrations applied, the
   restore bookmark and the image tags it starts.

**No provider variables.** OpenRouter needs no GitHub variable or secret:
PKCE needs no client secret, the callback is built from `APP_ORIGIN`, and the
app's name is fixed in code. The seven variables the removed Bedrock, Foundry
and Vertex AI plug-ins read are no longer read.

**The Worker's two secrets** are stored with `npx wrangler secret put` in
`shell/`, never in the repository or the `production` environment, and a
release keeps them:

- `VAULT_KEY`, the vault key (32 random bytes, base64), which wraps every
  user's own vault key. Set it once, before anyone uses Connect OpenRouter:

  ```sh
  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put VAULT_KEY
  ```

  Without it, Connect OpenRouter says the app's own side is not set up
  (missing VAULT_KEY). Never rotate it casually: it unwraps every user's
  vault key.
- `CF_ANALYTICS_TOKEN`, a Cloudflare API token with Account Analytics: Read
  only, with which Admin · Users reads Cloudflare's own Containers usage
  for the month beside the meter (`shell/src/meter/README.md`). It is sent
  only in that read's Authorization header. Without it, Admin · Users says
  Cloudflare's figures could not be read.

`ISSUER_KEYS` (the removed issuer's key) and `ENTRA_CERT_KEY` are no longer
read; the owner may delete them with `npx wrangler secret delete`.

After the release deploys, Admin · Price table fills at the next 06:00 UTC
refresh, or at once with Refresh model list on the Connect OpenRouter screen.

**D1 migrations** are numbered `.sql` files in `shell/migrations/`, forward
only, applied by that pipeline and never by hand. **Every schema change takes
two releases.** *Expand*: add the new table or column and switch the code
over, leaving the old in place. *Contract*: remove the old in a later release,
once no Worker version that may still run reads it. So the previous Worker
always works with the current schema, and a Worker rollback never needs a
schema rollback. The pipeline records the bookmark before every migration,
an expand one included.

**Data migrations** (backfills, reshaping rows, re-encrypting a vault) are
jobs in the shell Worker, not SQL files: `runDataMigration`
(`shell/src/data-migrations.ts`) runs a job user by user, commits each step's
writes and its `data_migration_steps` log row in one transaction, and skips a
step already logged, so a job is safe to run twice and an interrupted one
resumes where it stopped. A job starts after the Worker that carries it is
live; none exists yet, and the first one adds its start to the pipeline.

**Durable Object classes and their storage** (design-v3 8.4). The `Chief`,
`Run` and `Owner` classes are declared in `shell/wrangler.jsonc`'s `exports`
map, so a deploy creates, renames or deletes them; a class change cannot be
undone, so each is reviewed on its own, and a `deleted` class, which removes
its every object and its storage, needs the owner's word. Each object
upgrades its own storage when it wakes, with expand-only steps like a D1
migration, so the previous Worker still works on it
(`shell/src/objects/README.md`).

**Rolling the Worker back.** Each deploy is a Cloudflare Worker version.
List them with `npx wrangler versions list` (in `shell/`, with
`CLOUDFLARE_API_TOKEN` set) and go back to the previous one with
`npx wrangler rollback --message "<why>"`, or to a named one with
`npx wrangler rollback <version-id> --message "<why>"`. Migrations stay
applied: the rule above keeps the previous Worker working on the newer schema.
A rollback cannot cross a Durable Object class change: no version from
before the release that created, renamed or deleted a class can be rolled
back to, so the release that first declared `Chief`, `Run` and `Owner` is
the earliest a rollback reaches.
A version keeps the agent image map it was deployed with, so after rolling
back past an image release, new runs on that newer tag are refused ("not in
this Worker version's image map"): roll the image back too (below), or
release again.

**Restoring the database** is a deliberate, owner-approved act, never
automatic. D1's Time Travel restores to any minute in the last 30 days and
overwrites the database in place. Take the bookmark named in the release (or
`npx wrangler d1 time-travel info chief-of-staff --timestamp <time>`), then run
`npx wrangler d1 time-travel restore chief-of-staff --bookmark=<bookmark>`; it
prints the bookmark to undo the restore. Then roll the Worker back to the
version that ran on that schema.

### Releasing the agent image

The agent image is its own release unit with its own pipeline,
`.github/workflows/release-agent.yml` (design-v3 2.4, 2.6, ADR-017). Its tag
is `agent-v<version>-<run>`, from `agent/pyproject.toml` and the run number;
a tag never moves. The `Run` object starts a run's container on the tag its
record holds: new runs on the current tag, a parked run on the one it started
on (T22).

**How a tag becomes startable.** With Cloudflare's `durable_object`
scheduling, the images a `Run` object can start are the Worker version's own
image map, each entry a digest-pinned image in the account's registry, and
"the image map is uploaded with the Worker version"
(https://developers.cloudflare.com/containers/configuration/scheduling-policy/,
updated 2026-11-24). So a tag is startable once a Worker version with it in
its map is deployed, and every Worker release carries every kept tag.

On a push to `main` that touches `agent/` or `testdata/seam/`, in the GitHub
environment `production` (the shell's `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`), the pipeline:

1. runs `make check test` for the agent, builds the image for linux/amd64
   with its tag baked in, and runs it on an internal network with no
   internet beside a stand-in for the five names (`agent/smoke/run.sh`);
2. reads the image's own seam version and prompt label from the built image,
   and stops unless the shell at this commit speaks that seam (deploy order:
   the Worker that reads a seam deploys before the image that speaks it);
3. stops there, with a plain message, while the token or account id is not
   set, having pushed and deployed nothing;
4. pushes the image to the account's registry by its tag
   (`wrangler containers push`);
5. runs the shell's own pipeline at this commit (`release-shell.yml`) with
   the image's tag, digest, seam and prompt label, so its migrations apply,
   then it records the image as kept, then a Worker with the new tag in its
   map deploys, with that release's own checks of the current and the
   previous tag: schema, then Worker, then image;
6. checks the new tag live on that Worker version (a check another version
   ran is asked again) and only then points new runs at it (`agent_image_releases`),
   retires the tags no run needs any more (below), and creates a GitHub
   release with the tag.

**A live check** (`node scripts/agent-images.mjs check <tag> <run url> [worker tag]`) is
how a pipeline sees the deployed Worker serve an image, with every app path
behind Cloudflare Access: it inserts a request row in `agent_image_checks`;
the Worker's every-minute cron takes it and, in a `Run` object of its own
with no user, starts a container on the tag, asks it which of the five names
answer and whether anything outside them does, stops it, and writes the
result with the Worker version id and tag that ran it
(`shell/src/agent/image-checks.ts`). The pipeline waits up to five minutes
for the answer (`CHECK_TIMEOUT_S`; the sandbox's pipeline waits twenty, "The
sandbox" below) and fails unless it passed and, given the Worker version tag
a release just deployed, unless that version ran it. Within that same bound
it asks again, and logs why, when another Worker version answered (right
after a deploy the cron can still run on the version it replaced), or when a
ConnectTimeout made the check fail; any other failure fails at once
([ADR-017.2](docs/adr/017-release-units/017.2-live-check-waits-for-release.md)).

**Rolling the image back** is pointing new runs at the previous tag, the
release before the current tag in release order, rollbacks left out
(`previousRelease` in `shell/src/release/agent-images.ts`), with no Worker
deploy, since every kept tag is already in the image map: run "Release
agent image" by hand on `main` (Actions, Run workflow; on any other branch
both release pipelines do nothing) with `rollback` ticked. It checks that
tag live on the deployed Worker, then points new runs at it. A second
rollback steps further back, never forward to the tag just rolled back
from, and is refused once no release came before the current tag. The newer
tag stays kept, so a run that started on it still resumes on it.

**Retiring a tag** (`node scripts/agent-images.mjs retire`, run by each
image release after it points new runs at the new tag) sets `retired_at` on
every kept tag that is neither the current one, nor the previous one (a
rollback's target), nor one an unfinished run uses: each `Run` object writes
its run and tag to D1's `agent_runs` when it begins and marks it ended
when it ends (migration 0021), since a parked run resumes on the tag it
started on (T22). Every wait has a timeout, the longest three weeks, so a
tag is retired at most that long after it stops being the newest. A retired
tag leaves the image map of the next Worker release. It stays in the
registry, since the Worker versions already deployed, rollback targets
among them, still name it; deleting it (`wrangler containers images delete`)
breaks their starts and is not done.

**What it costs to run** (Cloudflare's pricing page, updated 2026-11-13, a
docs figure): a container is billed only while it runs, "for every 10ms that
they are actively running", and "Charges stop after the container instance
goes to sleep". Runs without a browser use the `basic` size (1/4 vCPU,
1 GiB, 4 GB disk); the `Run` object stops a step's container as soon as the
step ends and sets Cloudflare's inactivity stop at 60 seconds, so nothing
runs between steps or releases. Workers Paid includes 25 GiB-hours of memory,
375 vCPU-minutes and 200 GB-hours of disk a month, about 25 hours of `basic`;
beyond that a `basic` container costs at most about $0.028 an hour
($0.0000025 per GiB-second of memory, $0.000020 per vCPU-second of CPU while
working, $0.00000007 per GB-second of disk). A live check runs a container
for a few seconds, and a release runs three, well inside the included hours.
Images in the registry are not billed (50 GB per account). With the internet
switched off, a container's traffic goes only to the five names, inside
Cloudflare: no egress.

**A run that waits** runs no container while it waits: its `Run` object
sleeps until its one alarm (its timeout) or an answer wakes it, and each
resume is one more `basic` container for the seconds its step takes. A proof
run from Admin · Runs is one or two model calls on the user's own OpenRouter
key, through the model proxy and its budget stop, and a few seconds of
`basic` per step; the one that holds its container for the answer holds it
at most the hold time (L17, 10 minutes: about half a cent at the rates
above). No mail source is set up in M3, so mail costs nothing here. The one
built, Cloudflare Email Routing, is "Available on Free and Paid plans"
(developers.cloudflare.com/email-routing/, read 2026-11-29) if T117 chooses
it; its pages do not say how the Worker's email handler is billed, and
counted as a Worker request, a few test mails would sit far inside Workers
Paid's 10 million requests a month.

### The sandbox

The sandbox (T120, design-v3 2.4, ADR-019) is a second deployment of the
same code at `https://akshayprabhakant.com/sandbox/chief-of-staff`, where
every change is walked live as a user before its PR is offered to merge.
Automated tests are not that walk. The real app is still deployed only from
`main`, by the two release pipelines above.

**What is its own.** It shares no data with the real app:

| | Real app | Sandbox |
| --- | --- | --- |
| Address | `/chief-of-staff` | `/sandbox/chief-of-staff` |
| Access application (the portfolio-app tool's, owner only) | `chief-of-staff (/chief-of-staff)` | `chief-of-staff (/sandbox/chief-of-staff)` |
| Worker (and so its Durable Objects) | `chief-of-staff-shell` | `chief-of-staff-shell-sandbox` |
| D1 database | `chief-of-staff` | `chief-of-staff-sandbox` |
| Container application | `agent` | `sandbox-agent` |
| Registry repository | `chief-of-staff-agent` | `chief-of-staff-sandbox-agent` |
| `VAULT_KEY` | set by the owner | its own, set by the sandbox's first deploy |
| GitHub environment | `production` | `sandbox` |
| On every page | nothing | a "Sandbox · not the real app" banner, and "Sandbox · " before the title |
| NodeMaven key, and sub-user names (`shell/src/nodemaven/README.md`) | `chief-of-staff`, `cos_…` | `chief-of-staff-sandbox`, `cos_sbx_…` |

Every HTML page the sandbox serves is marked as the sandbox's, so it is
never mistaken for the real app (`shell/src/deployment-mark.ts`). The label
is `define.COS_DEPLOYMENT_LABEL`, written into the Worker when it is built:
empty in `shell/wrangler.jsonc`, `"Sandbox"` in `shell/wrangler.sandbox.jsonc`.
The sandbox's config is refused without one, and so is a `wrangler.jsonc`
whose label is not empty: the sandbox's run sweep (below) keys on the label.

The sandbox starts with no OpenRouter or NodeMaven account connected, and has
no `CF_ANALYTICS_TOKEN`, so its Admin · Users says Cloudflare's figures could
not be read. Each paid service or outside account in the sandbox (OpenRouter,
NodeMaven, Chrome containers, R2, any LinkedIn use) is named with its
purpose and price, and the owner decides before it is enabled.

**Its config.** `shell/wrangler.sandbox.jsonc` holds only the sandbox's own
values: its Worker name, its path (`define.COS_BASE_PATH`, which
`shell/src/paths.ts` builds every path from), its page label (above), its
NodeMaven names (above), its route, its database, its container.
`node scripts/sandbox-config.mjs wrangler.sandbox.json` (in `shell/`) writes
`wrangler.jsonc` with each of those top-level keys put in place
(`src/release/sandbox-config.ts`). It refuses, naming what to change:

- a key in `wrangler.jsonc` that the sandbox file does not replace, other
  than the ones it takes as they are today (`main`, `compatibility_date`,
  `workers_dev`, `vars`, `dev`, `durable_objects`, `triggers`,
  `version_metadata`): a key the real app adds later is refused until it is
  replaced or added to that list;
- one of those keys set in the sandbox file: it restates nothing it takes
  as it is, so its own `durable_objects` can never bind the real app's
  objects;
- any of the real app's own names;
- a route other than `akshayprabhakant.com/sandbox/chief-of-staff` with
  nothing, `*` or `/*` after it: a branch is deployed before it is reviewed,
  so no route of the sandbox's may match another host or a path outside its
  own;
- a container application, or a class's container, other than
  `sandbox-agent`;
- other Durable Object classes or containers than the real app's;
- the placeholder database id;
- a NodeMaven key name or sub-user prefix (`define.COS_NODEMAVEN_KEY_NAME`,
  `define.COS_NODEMAVEN_SUBUSER_PREFIX`) that is missing or the real app's.

So when the real app first binds an R2 bucket, the sandbox's deploy stops
until `wrangler.sandbox.jsonc` names the sandbox's own bucket, made that day
with `npx wrangler r2 bucket create <name>`. The release scripts work on the
config `SHELL_CONFIG` names (unset: `wrangler.jsonc`), and read its database
and agent container from it.

**Setting it up, once.**

1. The portfolio-app tool makes the sandbox's Access application and D1
   database, and writes the database id into `shell/wrangler.sandbox.jsonc`.
   Run it from a clone whose `origin` is this GitHub repository:
   `portfolio-app bootstrap --repo akshayDev17/chief-of-staff --path /sandbox/chief-of-staff --d1 chief-of-staff-sandbox --wrangler shell/wrangler.sandbox.jsonc --apply`.
   Never pass `--access-vars` here: it writes `ACCESS_AUD` into
   `production`, the real app's environment.
2. The GitHub environment `sandbox` gets the secrets
   `CLOUDFLARE_API_TOKEN` (the same narrow deploy token) and
   `CLOUDFLARE_ACCOUNT_ID`, and the variables `ACCESS_AUD` (the AUD tag the
   tool prints for the sandbox's Access application) and
   `ACCESS_TEAM_DOMAIN`.
3. The first deploy below makes the sandbox's Worker, container
   application and registry repository, and sets its own `VAULT_KEY`. When
   the Worker has none, 32 fresh random bytes go up with that version
   (`wrangler deploy --secrets-file`), never printed and never the real
   app's. Its live check ("A live check" above) is answered late, once
   Cloudflare starts the new Worker's Cron Triggers: they "may take several
   minutes (up to 15 minutes) to propagate"
   (developers.cloudflare.com/workers/configuration/cron-triggers/), and
   took about ten on the first deploy of 2026-11-30. So the sandbox's
   pipeline waits up to twenty minutes for a live check
   (`CHECK_TIMEOUT_S: 1200` in `sandbox.yml`), where the real app's
   pipelines wait five.

**Deploying a branch.** Run "Deploy to the sandbox" on the branch
(`.github/workflows/sandbox.yml`; Actions, Run workflow, or
`gh workflow run sandbox.yml --ref <branch>`). It runs by hand only, and on
any branch but `main`: run on `main`, it stops before checking anything out.
One deploy runs at a time; a second waits and never cancels one in
progress. It runs both components' checks and tests, builds and smoke-runs
the branch's agent image, and pushes it to the sandbox's repository. Then,
in the release order:

1. the sandbox's database, rebuilt for the branch (below, "Its clean
   database");
2. the image, recorded as kept there;
3. the Worker, deployed as `sandbox-v<version>-<run>` with that image alone
   in its map;
4. the image, checked live on that Worker version;
5. new runs, pointed at it;
6. the runs on any other tag, ended, and every other kept tag forgotten.

The run's summary names the branch, commit, tags, the migrations applied,
the rows carried and the Time Travel bookmark taken before the rebuild. There is
one sandbox, so the last run wins (ADR-019.5). On the real app every kept
tag stays in the Worker's image map, so a parked run can resume on the image
it started on, and a Worker that does not speak every kept tag's seam is
refused. The sandbox's runs are walk runs and it needs no history, so its
deploy keeps only its own image
(`node scripts/agent-images.mjs release-config <out> sandbox <tag>`): no
older image, whatever its seam or state, can stop it. Once new runs point
at that image, the Worker's every-minute cron ends each unfinished run on
any other tag (`shell/src/agent/sandbox-runs.ts`), and the run's page says
"Ended: the sandbox was redeployed with an agent that can't continue this
run." Then the deploy forgets every other kept tag (`forget-others <tag>`),
waiting up to twenty minutes for the cron. To deploy again, run it again: a
re-run of the same run is refused when it records its image.

**Its clean database** (T122, ADR-020.5). Every sandbox deploy rebuilds the
sandbox's database for its branch, so the database always matches the
deployed code and a dropped branch's tables and columns never outlive it:
`node scripts/sandbox-rebuild.mjs --remote` (`src/release/sandbox-rebuild.ts`)

1. reads the owner's own rows the walks rely on: `users` (the owner's id,
   which every vault seal binds and their `Chief` object is named by),
   `vault_keys`, `vault_items`, `provider_connections`,
   `nodemaven_connection`, `nodemaven_sub_users`, `provider_budgets`,
   `task_routes`, `user_models`, `provider_model_lists`, `model_price_caps`,
   `model_latest_tests`, the unfinished `agent_runs`, and the current price
   snapshot (its `price_snapshots` row, `model_price_rows`,
   `openrouter_catalogs`, `model_price_figures` and `price_host_reads`) with
   `strength_lines`, without which every saved task model reads as withdrawn
   until Refresh model list;
2. records D1's Time Travel bookmark;
3. empties the database in place: every table dropped, newest first,
   leaving its id, so its Time Travel history stays;
4. applies the branch's own `migrations/` folder, all of it, to it;
5. puts those rows back, naming only the columns the rebuilt tables have; a
   text value too long for one D1 statement (the stored catalogue) goes back
   in pieces, by the row's primary key.

It is refused, touching nothing, unless `SHELL_CONFIG` binds the very
database `wrangler.sandbox.jsonc` names, by name and id, and its pages carry
the Sandbox label; the real app's pipelines never run it. It prints no row.
The vault rows are ciphertext under the sandbox's own `VAULT_KEY`, a Worker
secret the rebuild does not touch, so the owner's sandbox connections keep
working, with the task models they picked. The sandbox's spend restarts
from zero; nothing else is carried.
`make rebuild-check` runs it against local D1 databases.

When it fails after emptying the database, it prints the restore command
with its bookmark:
`npx wrangler d1 time-travel restore chief-of-staff-sandbox --bookmark=<bookmark>`
(in `shell/`, with `CLOUDFLARE_API_TOKEN` set) puts the database back as it
was, and the next deploy rebuilds it again. If the owner's rows ever cannot
be put back, the one step that restores them is: on the sandbox, Connect
OpenRouter on its Connect OpenRouter screen, connect NodeMaven on Admin · NodeMaven
(first revoking the sandbox's old `chief-of-staff-sandbox` key in NodeMaven's
dashboard), and set the budget and task models again.

**The walk.** Open the sandbox's address in a real browser, sign in, and
walk the ticket's live checks as a user, on a phone and a desktop width,
with screenshots, recorded on the ticket. The walk ticks the PR's acceptance
checklist (the ticket's live checks plus the fixed awkward cases, from
`.github/pull_request_template.md`, ADR-020.4). Then the PR is offered to the
owner to merge, and after the merge the walk is repeated briefly on the real
app.

**What it does not prove.** The sandbox holds only the owner's own carried rows. It proves the branch's
code at its own address, on its own data. It does not prove anything about
the real app's existing records, secrets or route. Since each deploy
rebuilds the sandbox's database, a branch's migration there never runs on
existing rows either: `make migrations` (every migration applied on top of
the made-up persona's rows) covers that.

**What it costs to run.** Docs figures. Every included amount is the
account's, shared with the real app.

- Workers Paid adds no plan fee: "10 million included per month" requests,
  "30 million CPU milliseconds included per month"
  (developers.cloudflare.com/workers/platform/pricing/, modified
  2026-11-18). The sandbox runs the real app's two Cron Triggers, about
  43,200 calls a month.
- Durable Objects: "1 million / month" requests and "400,000 GB-s / month"
  included (same page).
- D1: the first 25 billion rows read, 50 million rows written and 5 GB a
  month are included (developers.cloudflare.com/d1/platform/pricing/,
  modified 2026-10-30).
- Containers: a few seconds of `basic` per deploy and per walked step,
  inside the included hours ("What it costs to run" above).
- GitHub Actions: free on this public repository.

R2 and Chrome containers cost only once the owner enables them in the
sandbox.

**Its cost on the real app's page.** Admin · Users sets the real app's
meter beside Cloudflare's figures for the real app's own containers only.
The sandbox's container spend sits on its own "Sandbox" line below, read
from the same Cloudflare dataset by container application, so it never
hides in the real numbers (`shell/src/meter/README.md`, "Whose
containers"). The sandbox's own deploy passes no such map: the line is
the real app's page's only.

**Removing it** removes only its own resources:

- `npx wrangler delete --name chief-of-staff-shell-sandbox`, with its
  container application `sandbox-agent`;
- the `chief-of-staff-sandbox-agent` images
  (`wrangler containers images delete`);
- `npx wrangler d1 delete chief-of-staff-sandbox`;
- the sandbox's Access application;
- the GitHub environment `sandbox`.

### Secret scan

[gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 scans the history
reachable from `HEAD` and the working tree (`make secret-scan`) and fails the
build on a match. Its workflow, `.github/workflows/secret-scan.yml`, runs on
every pull request and on a push to any branch. The same scanner runs as a pre-commit hook on staged changes.
To set it up once per clone:

```sh
brew install gitleaks   # or a release binary from GitHub
make hooks              # sets core.hooksPath to .githooks
```
