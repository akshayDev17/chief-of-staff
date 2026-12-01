# ADR-019: a sandbox deployment, where every change is walked live before it merges

Source: [design-v3](../../design-v3.md), section 2.4; plan ticket T120 (milestone M4).

## Status

Accepted (2026-11-30).

## Context

Only `main` is deployed: the shell's and the agent image's release pipelines run on a push to `main`, and no branch's Worker is deployed. So a change can be walked live only after it merges. The owner does not count automated tests as that check (2026-11-30: "i dont consider ai generated unit and integration tests as tests, they are pure slop"). After merging PRs 69 and 70 untested once, by exception, the owner asked for "a sandbox COS so that all features being created, all new code being written can be successfully "live tested" there and once that passes is when the new code should be merged to main."

## Considered options

- **A second deployment of the same code, with its own resources** (decided).
- **A fork or long-lived branch with its own config.** It would drift from `main`, so walking it would not prove what merges.
- **Cloudflare's preview versions of the real Worker** (`wrangler versions upload`). A preview version is a version of the real Worker: it reaches the same Durable Objects (each user's `Chief`, the owner-level object) and the same secrets, the vault key among them. A walk would then read and write the owner's real records.
- **Wrangler's built-in `env.sandbox` section in wrangler.jsonc.** It would work for Wrangler, but the owner's portfolio-app tool, which creates every app's D1 database and writes its id, writes only a top-level `d1_databases` entry.

## Rejected options and why

Who rejected each option: not recorded; the reasons are this record's own, from design-v3 section 2.4 and T120.

- **A fork or long-lived branch**: it drifts, so a walk there would not prove the code that merges.
- **Preview versions of the real Worker**: they reach the real app's objects and secrets.
- **Wrangler's `env.sandbox`**: the setup tool cannot write the sandbox's database id into it.

## Decision

The sandbox is a deployment target of the same code, not a fork: one codebase, two environments, each with its own secrets and bindings.

- **Address.** The sandbox serves `https://akshayprabhakant.com/sandbox/chief-of-staff`. Every path is built from one prefix written into the Worker when it is built (`define.COS_BASE_PATH`, `shell/src/paths.ts`). So neither the real app's route nor its Access application matches the sandbox. Its own Access application, made by the portfolio-app tool, lets in only the owner.
- **Resources.** The sandbox has its own Worker (`chief-of-staff-shell-sandbox`, so its own Durable Object namespaces), its own D1 database (`chief-of-staff-sandbox`), its own container application (`sandbox-agent`; the name is unique in the account), its own registry repository (`chief-of-staff-sandbox-agent`, so a real tag never moves) and its own vault key. Its R2 bucket is added on the day the real app first binds one. The sandbox starts with no OpenRouter or NodeMaven account connected.
- **Config.** `shell/wrangler.sandbox.jsonc` holds only the sandbox's own values. The deployed config is `wrangler.jsonc` with each of those top-level keys put in place. The merge refuses when `wrangler.jsonc` has a key the sandbox file does not replace, other than the few it takes as they are (the code and how it runs), when the sandbox file sets one of those few itself (its own `durable_objects` could bind the real app's objects by `script_name`), when the sandbox would use any of the real app's own names, when its route is anything but its own address (`akshayprabhakant.com/sandbox/chief-of-staff` with nothing, `*` or `/*` after it) or a class would start any container but `sandbox-agent` (a branch is deployed before it is reviewed, so the merge is the only check at that point), when it would declare other classes or containers, or while its database id is the placeholder (`shell/src/release/sandbox-config.ts`). So anything the real app adds later stops the sandbox's deploy until the sandbox has its own, or the key is taken as it is.
  Amended by [019.5](019.5-sandbox-keeps-own-image.md).
- **Deploys.** `.github/workflows/sandbox.yml` runs by hand on any branch but `main`, in the GitHub environment `sandbox`; run on `main`, it stops before checking anything out. One sandbox deploy runs at a time: a second waits and never cancels one in progress. It runs in the release order: the branch's D1 migrations on the sandbox's database, its image recorded as kept there, the Worker with that image in its map, the image checked live on that version, then new runs pointed at it. The release scripts take the deployment's config (`SHELL_CONFIG`), and read its database and container from it. The real app's pipelines are unchanged and still run only on `main`.
  Amended by [019.5](019.5-sandbox-keeps-own-image.md) and [020.5](../020-delivery-process/020.5-sandbox-clean-database.md).
- **The walk.** Each ticket's live checks are walked in the sandbox as a user, on a phone and a desktop, with screenshots, and recorded on the ticket. Only then is the PR offered to the owner to merge. After the merge, the walk is repeated briefly on the real app. Each paid service or outside account in the sandbox is named, with its purpose and price, and the owner decides before it is enabled.

## Consequences

A change is seen working live before it merges. The sandbox runs one branch at a time: the last deploy wins. A branch's migrations stay applied to the sandbox's database after another branch is deployed. They are expand-only (section 8.4), so the next branch still runs, but the sandbox's schema can hold tables from a branch that never merged. The sandbox runs the same Cron Triggers as the real app. Its usage counts against the same account's included Workers Paid amounts as the real app's. The sandbox proves the code at its own address with empty data. It does not prove anything about the real app's existing records, its secrets or its route: the brief repeat of the walk after the merge covers those. Removing the sandbox removes only its own resources: its Worker, container application, registry images, D1 database, Access application and GitHub environment.

Amended by [020.5](../020-delivery-process/020.5-sandbox-clean-database.md).
