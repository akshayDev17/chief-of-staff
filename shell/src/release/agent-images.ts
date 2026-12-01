// What the release pipelines need about agent image tags (design-v3 2.4,
// ADR-017), as plain functions; scripts/agent-images.mjs runs them against
// the deployed D1 and the registry.
//
//   releaseConfig(raw, kept, accountId) -> config   wrangler.jsonc with the image map
//   agentContainer(raw) -> name | undefined          the container `Run` objects start
//   imageRepository(container) -> repository         where that container's images are pushed
//   seamsRefused(kept, accepted) -> KeptImage[]      kept tags this Worker would not speak
//   previousRelease(pointers) -> tag | null          a rollback's target
//   tagsToRetire(kept, pointers, inUse) -> tags      kept tags nothing needs any more
//   readLiveCheck(row, workerTag) -> CheckReading    what a live check's answer means for the release
//   isImageTag(tag) / isRunUrl(url)                  what the pipelines may write into SQL
//
// The image map. With Cloudflare's `durable_object` scheduling, the images a
// `Run` object can start are the Worker version's own map, "uploaded with the
// Worker version", each entry a digest-pinned image in the account's
// registry (containers/configuration/scheduling-policy/). So every Worker
// release is deployed with every kept tag in its map, read from
// agent_images at release time: a Worker release always still starts the
// previous image and any tag a parked run started on, and a new tag becomes
// startable with the Worker version its own pipeline deploys.

export interface KeptImage {
  tag: string;
  digest: string;
  seam: number;
}

type Raw = Record<string, unknown> & { containers?: Array<Record<string, unknown>>; exports?: Record<string, { container?: unknown }> };

const TAG = /^agent-v\d+\.\d+\.\d+-\d+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ACCOUNT = /^[0-9a-f]{32}$/;

export const isImageTag = (tag: string): boolean => TAG.test(tag);
// A pipeline run's own URL, the `by` of a row it writes.
export const isRunUrl = (url: string): boolean => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(\/attempts\/\d+)?$/.test(url);

// The agent container: the one `exports.Run.container` names, so the one each
// Run object starts. `agent` in wrangler.jsonc; the sandbox's is its own
// (wrangler.sandbox.jsonc), since a container application's name is unique in
// the account.
export const agentContainer = (raw: Raw): string | undefined => {
  const name = raw.exports?.Run?.container;
  return typeof name === "string" && (raw.containers ?? []).some((c) => c.name === name) ? name : undefined;
};

// Each container's images have their own registry repository:
// `chief-of-staff-agent` for the real app's `agent`, and
// `chief-of-staff-sandbox-agent` for the sandbox's, so a sandbox image never
// lands under a tag of the real app's (a tag never moves).
export const imageRepository = (container: string): string => `chief-of-staff-${container}`;

export const imageRef = (accountId: string, container: string, digest: string): string => `registry.cloudflare.com/${accountId}/${imageRepository(container)}@${digest}`;

// The config a release deploys: the repository's, with the agent container's
// image map set to every kept tag. A config with no agent container yet is
// returned as it is.
export function releaseConfig(raw: Raw, kept: KeptImage[], accountId: string): Raw {
  const containers = raw.containers ?? [];
  const agent = agentContainer(raw);
  if (agent === undefined) return raw;
  if (kept.length && !ACCOUNT.test(accountId)) throw new Error("CLOUDFLARE_ACCOUNT_ID is not an account id");
  const images: Record<string, { image: string }> = {};
  for (const k of kept) {
    if (!isImageTag(k.tag) || !DIGEST.test(k.digest)) throw new Error(`agent_images holds a row that is no image: ${JSON.stringify(k)}`);
    images[k.tag] = { image: imageRef(accountId, agent, k.digest) };
  }
  return {
    ...raw,
    containers: containers.map((c) => {
      if (c.name !== agent) return c;
      const { images: _, ...rest } = c;
      return kept.length ? { ...rest, images } : rest;
    }),
  };
}

// Every Worker release still speaks every kept image's seam (ADR-017): a
// Worker that would not is refused before it deploys. The sandbox's deploy
// keeps no tag but its own in its map, so this does not apply to it
// (scripts/agent-images.mjs release-config sandbox, ADR-019.5).
export const seamsRefused = (kept: KeptImage[], accepted: readonly number[]): KeptImage[] => kept.filter((k) => !accepted.includes(k.seam));

export interface ImagePointer {
  tag: string;
  kind: "release" | "rollback";
}

// The previous tag: the release before the one new runs start on, in
// release order, rollbacks left out. `pointers` is agent_image_releases,
// newest first; the newest names the current tag. So a second rollback steps
// further back, never forward to the tag just rolled back from, and there is
// none once the current tag is the first release.
export function previousRelease(pointers: readonly ImagePointer[]): string | null {
  const current = pointers[0]?.tag;
  const released = pointers.filter((p) => p.kind === "release").map((p) => p.tag);
  const at = current === undefined ? -1 : released.indexOf(current);
  if (at < 0) return null;
  return released.slice(at + 1).find((t) => t !== current) ?? null;
}

// The kept tags that can be retired (T22): neither the one new runs start
// on, nor the previous one (a rollback's target), nor one an unfinished run
// uses (`inUse`, from agent_runs: a parked run resumes on the tag it started
// on). Every wait has a timeout, the longest three weeks, so a tag is
// retired at most that long after it stops being the newest. A retired tag
// leaves the image map of the next Worker release; the Worker versions
// already deployed keep it, so its image stays in the registry.
export function tagsToRetire(kept: readonly KeptImage[], pointers: readonly ImagePointer[], inUse: ReadonlySet<string>): string[] {
  // Before the first release, a kept tag is the one being released.
  if (!pointers.length) return [];
  const keep = new Set([pointers[0]?.tag, previousRelease(pointers)].filter((t): t is string => typeof t === "string"));
  return kept.map((k) => k.tag).filter((tag) => !keep.has(tag) && !inUse.has(tag));
}

// A live check's row as a pipeline reads it back from agent_image_checks
// (migration 0018; src/agent/image-checks.ts writes it).
export interface CheckRow {
  done_at: string | null;
  ok: number | null;
  worker_tag: string | null;
  result: string | null;
}

export type CheckReading = { next: "wait" } | { next: "pass" } | { next: "ask-again"; why: string } | { next: "fail"; why: string };

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const timedOut = (v: unknown): boolean => isObject(v) && typeof v.error === "string" && /\bConnectTimeout\b/.test(v.error);

// A failed check that a ConnectTimeout failed: the check itself ended in
// one, or each of the five names either answered or timed out connecting,
// at least one timed out, and nothing outside them answered. A timeout on
// the host outside the five names is no failure: the container's internet
// is switched off, so a passing check has one there (src/agent/container.ts).
function failedOnConnectTimeout(result: unknown): boolean {
  if (!isObject(result)) return false;
  if (timedOut(result)) return true;
  const names = isObject(result.names) ? Object.values(result.names) : [];
  const internet = isObject(result.internet) ? Object.values(result.internet) : [];
  return names.some(timedOut) && names.every((n) => timedOut(n) || (isObject(n) && n.status === 200)) && internet.every((r) => isObject(r) && r.status === undefined);
}

// What a live check's answer means for the release that asked for it
// (scripts/agent-images.mjs check, ADR-017.2). Unanswered: wait. Answered
// by another Worker version than `workerTag`, the release's own, when it
// names one: ask again, whatever it found, since that answer says nothing
// of the release (a release's first checks can still reach the version it
// replaced, AKS-194). Failed on a ConnectTimeout: ask again. Any other
// failure fails the release at once.
export function readLiveCheck(row: CheckRow | undefined, workerTag?: string): CheckReading {
  if (!row?.done_at) return { next: "wait" };
  if (workerTag !== undefined && row.worker_tag !== workerTag) {
    return { next: "ask-again", why: `Worker version ${row.worker_tag ?? "(no tag)"} was still answering, not ${workerTag}, the release just deployed` };
  }
  if (row.ok === 1) return { next: "pass" };
  const result: unknown = JSON.parse(row.result ?? "null");
  if (failedOnConnectTimeout(result)) return { next: "ask-again", why: `it failed on a ConnectTimeout on Worker version ${row.worker_tag ?? "(no tag)"}` };
  return { next: "fail", why: `it failed on Worker version ${row.worker_tag ?? "(no tag)"}` };
}
