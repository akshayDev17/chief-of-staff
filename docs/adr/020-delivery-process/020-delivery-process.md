# ADR-020: how a change goes from ticket to main: probe, build, sandbox walk, auto-merge, bugs as sub-issues

- **Date:** 2026-12-01
- **Milestone:** M4 · Proof 3: the container browser signs in to LinkedIn, opens Easy Apply
- **Linear tickets:** T120 (AKS-138)
- **Replaces:** nothing

## Status

Accepted (2026-12-01). Amended by [020.4](020.4-pr-acceptance-checklist.md) and [020.5](020.5-sandbox-clean-database.md).

## Owner's words

Not recorded for this record as a whole; each sub-record quotes the owner's words for its own decision.

## Context

[ADR-019](../019-sandbox/019-sandbox.md) gave the app a sandbox, where every change is walked live before it merges. The decisions on how a change moves from its ticket to `main` were taken one at a time in M4, and they apply to every change, not only to the sandbox. This record holds them together.

## Considered options

Each sub-record lists the options for its own decision.

## Rejected options and why

Each sub-record lists its own rejected options, who rejected them and why.

## Decision

A change goes from its Linear ticket to `main` in this order:

1. **Probe.** Before building on a third-party API, every exact call is probed with the real credential in the sandbox ([020.3](020.3-probe-before-building.md)).
2. **Build.** The change is built on its own branch and opened as a PR.
3. **Sandbox walk.** The branch is deployed to the sandbox and the ticket's live checks are walked there, with the result recorded on the ticket ([ADR-019](../019-sandbox/019-sandbox.md)).
4. **Auto-merge.** On the guarded path, the PR merges itself once its checks are green, it has no conflicts and its walk has passed; anything outside that path goes to the owner ([020.1](020.1-auto-merge-after-walk.md)).
5. **Bugs as sub-issues.** A bug found on a walk is a sub-issue of the work ticket whose code it is in, and that ticket is not Done while it is open ([020.2](020.2-bugs-as-sub-issues.md)).

## Consequences

Each step's rule lives in its sub-record; a changed step is a new sub-record here marked "Replaces".

## Evidence

See each sub-record.
