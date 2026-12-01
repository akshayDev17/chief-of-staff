# Decision records

The decision records of [design-v3](../design-v3.md), one folder per feature, in the template of the course's `ADR_structure.md`: status, context, considered options, rejected options and why, decision, consequences. Context, decision and consequences are the design's own wording. The considered options and rejected options are taken from the design's comparison tables, and from the alternatives its text names, with the reasons it gives, in the sections each record cites; where the design compares no alternatives for a decision, the record says so and lists only those its text names. A record replaced by a later decision keeps its file, with its status set to "Superseded by ADR-`<n>`" and a link to the new record; the new record says which one it supersedes.

Every decision is recorded as a record or a sub-record. A feature's folder is `docs/adr/<NNN>-<feature>/`: the record's number and a short name for its feature, taken from its title (for example `019-sandbox/`). It holds the parent record `<NNN>-<feature>.md` and its sub-records `<NNN>.<k>-<short-name>.md`, numbered from 1 in the order they were taken. A sub-record states its date, milestone, Linear tickets, the owner's exact words (or "not recorded"), the options, the rejected options with who rejected each, the full reason and the owner's exact words where the owner rejected it (or "reason not recorded"), the decision, its consequences, the probe or live evidence, and its status. A decision is never changed by editing its record: a changed decision is a new sub-record marked "Replaces `<id>`", and the record it replaces stays as written. An amendment once written inside a record is now its own sub-record, and the record says "Amended by `<NNN>.<k>`" where the note was. Each Linear ticket links the records that name it.

## By feature

| Record | Subject | Design section | Sub-records |
| --- | --- | --- | --- |
| [ADR-001](001-models/001-models.md) | Models: three providers, registered per user, connected with no key held, one proxy with the app's own price table. Superseded by ADR-018 (2026-11-27) | 1.9 (history) | |
| [ADR-002](002-adk-containers/002-adk-containers.md) | ADK in Python in Cloudflare Containers, inside a Worker shell, one `Chief` per user | 2.7 | |
| [ADR-003](003-browsers/003-browsers.md) | Browser Run reads; Chrome in a container acts, through NodeMaven residential proxies, each user's own sessions | 3.7 | [003.1](003-browsers/003.1-nodemaven-api-key-only.md) one NodeMaven account, the owner's; API key only, the app mints its own key<br>[003.2](003-browsers/003.2-state-from-proxy-username.md) one state, read from the pasted Proxy Setup username (replaced by 003.3)<br>[003.3](003-browsers/003.3-state-chosen-on-card.md) one state, chosen on the card from NodeMaven's list, never widened (replaces 003.2)<br>[003.4](003-browsers/003.4-sub-keys-cannot-list-keys.md) sub-keys cannot list keys<br>[003.5](003-browsers/003.5-regenerate-keeps-sub-keys.md) Regenerate does not revoke sub-keys<br>[003.6](003-browsers/003.6-app-key-manages-sub-users.md) the app's key can create, read and delete sub-users<br>[003.7](003-browsers/003.7-location-check-limits.md) location check: at most 20 seconds, Maharashtra is `maharashtra`<br>[003.8](003-browsers/003.8-exit-check-through-sub-user.md) location check passes through an app-made sub-user<br>[003.9](003-browsers/003.9-real-traffic-through-sub-user.md) real traffic through an app-made sub-user exits in the state, sticky, not flagged |
| [ADR-004](004-linkedin-browser/004-linkedin-browser.md) | LinkedIn: one browser per user, fixed scripts, page budget; the user signs in, no password stored | 4.10 | |
| [ADR-005](005-linkedin-roles/005-linkedin-roles.md) | LinkedIn is the only source of roles | 5.7 | |
| [ADR-006](006-one-application/006-one-application.md) | One application per role group, unique index and two-step submit | 5.7 | |
| [ADR-007](007-answers-from-hub/007-answers-from-hub.md) | Answers only from the user's hub; a missing fact raises an alert once | 6.10 | |
| [ADR-008](008-cited-text/008-cited-text.md) | Generated text cites evidence and passes an independent check | 7.3 | |
| [ADR-009](009-private-data/009-private-data.md) | Private data only in the owner's Cloudflare account, separated per user | 8.6 | |
| [ADR-010](010-application-email/010-application-email.md) | Each user's own application email; Connect Gmail read-only; discard-first gate | 9.6 | |
| [ADR-011](011-dashboard/011-dashboard.md) | The dashboard: own screens and API, per user, installable, behind the site's sign-in | 10.7 | |
| [ADR-012](012-long-waits/012-long-waits.md) | Every wait is a long-running tool call; effects recorded first | 2.7 | |
| [ADR-013](013-personality-answers/013-personality-answers.md) | Personality-style answers from a presentation profile, with an item ledger | 8.6 | |
| [ADR-014](014-multi-user/014-multi-user.md) | Multi-user, invite-only, two tiers, per-user objects, a meter on every account | 11.10 | |
| [ADR-015](015-linkedin-safety/015-linkedin-safety.md) | Keeping each LinkedIn account safe: signals, stop rule, learning record | 4.3 | |
| [ADR-016](016-no-captcha/016-no-captcha.md) | No captcha solved in v1 | 3.7 | |
| [ADR-017](017-release-units/017-release-units.md) | Components and their release units, each stated where it is designed | 2.7 | [017.1](017-release-units/017.1-openrouter-units.md) the release units OpenRouter-only removed<br>[017.2](017-release-units/017.2-live-check-waits-for-release.md) a release's live image check waits for its own Worker version, within one bound |
| [ADR-018](018-openrouter/018-openrouter.md) | OpenRouter, the only model provider: Connect OpenRouter through OpenRouter's own consent page, the key in the user's vault, tokens and cost from OpenRouter's reply. Supersedes ADR-001 | 1.9 | |
| [ADR-019](019-sandbox/019-sandbox.md) | A sandbox deployment: the same code at its own address with its own data, where every change is walked live before it merges | 2.4 | [019.1](019-sandbox/019.1-sandbox-setup.md) sandbox setup<br>[019.2](019-sandbox/019.2-sandbox-banner.md) sandbox banner<br>[019.3](019-sandbox/019.3-sandbox-cost-apart.md) sandbox cost shown apart<br>[019.4](019-sandbox/019.4-sandbox-key-names.md) sandbox NodeMaven key names<br>[019.5](019-sandbox/019.5-sandbox-keeps-own-image.md) a sandbox deploy keeps only its own image, ending the runs on any other |
| [ADR-020](020-delivery-process/020-delivery-process.md) | How a change goes from ticket to main: probe, build, sandbox walk, auto-merge, bugs as sub-issues | — | [020.1](020-delivery-process/020.1-auto-merge-after-walk.md) auto-merge after a sandbox walk (replaces part of ADR-019)<br>[020.2](020-delivery-process/020.2-bugs-as-sub-issues.md) bugs as sub-issues<br>[020.3](020-delivery-process/020.3-probe-before-building.md) probe before building<br>[020.4](020-delivery-process/020.4-pr-acceptance-checklist.md) every PR carries an acceptance checklist, awkward cases included<br>[020.5](020-delivery-process/020.5-sandbox-clean-database.md) every sandbox deploy rebuilds the sandbox's database for its branch, carrying the owner's own rows (amends ADR-019) |

## By milestone

Each record sits under the Linear milestone of the tickets it names. ADR-001 to ADR-017 name no ticket and sit under M0, where they were decided in the design review of design-v3 (T01 to T04); T08 (M1) recorded them as files here. ADR-018 and 017.1 name none and sit under the ticket that built ADR-018, T16. A sub-record with no ticket of its own sits under the milestone it was taken in.

| Milestone | Records | Linear tickets |
| --- | --- | --- |
| M0 · Design review: design-v3, the dashboard and every surface, for both tiers | [ADR-001](001-models/001-models.md) to [ADR-017](017-release-units/017-release-units.md), decided here; recorded as files by T08 (AKS-12) in M1 · Repository foundation | T01 to T04 (AKS-5 to AKS-8) |
| M2 · Proof 1: a real model answers through the app, on OpenRouter | [ADR-018](018-openrouter/018-openrouter.md), [017.1](017-release-units/017.1-openrouter-units.md) | T16 (AKS-20) |
| M4 · Proof 3: the container browser signs in to LinkedIn, opens Easy Apply | [ADR-019](019-sandbox/019-sandbox.md), [019.1](019-sandbox/019.1-sandbox-setup.md), [ADR-020](020-delivery-process/020-delivery-process.md), [020.1](020-delivery-process/020.1-auto-merge-after-walk.md) | T120 (AKS-138) |
| | [019.2](019-sandbox/019.2-sandbox-banner.md) | AKS-175 |
| | [019.3](019-sandbox/019.3-sandbox-cost-apart.md) | T120 (AKS-138), AKS-177 |
| | [019.4](019-sandbox/019.4-sandbox-key-names.md) | AKS-180 |
| | [019.5](019-sandbox/019.5-sandbox-keeps-own-image.md) | T120 (AKS-138), AKS-186 |
| | [020.2](020-delivery-process/020.2-bugs-as-sub-issues.md) | none of its own |
| | [020.3](020-delivery-process/020.3-probe-before-building.md) | none of its own (prompted by T121, AKS-182) |
| | [020.4](020-delivery-process/020.4-pr-acceptance-checklist.md) | T123 (AKS-188) |
| | [020.5](020-delivery-process/020.5-sandbox-clean-database.md) | T122 (AKS-187) |
| | [017.2](017-release-units/017.2-live-check-waits-for-release.md) | T21 (AKS-25), AKS-194 |
| | [003.1](003-browsers/003.1-nodemaven-api-key-only.md), [003.2](003-browsers/003.2-state-from-proxy-username.md), [003.3](003-browsers/003.3-state-chosen-on-card.md), [003.6](003-browsers/003.6-app-key-manages-sub-users.md) to [003.9](003-browsers/003.9-real-traffic-through-sub-user.md) | T28 (AKS-32) |
| | [003.4](003-browsers/003.4-sub-keys-cannot-list-keys.md), [003.5](003-browsers/003.5-regenerate-keeps-sub-keys.md) | T121 (AKS-182) |
