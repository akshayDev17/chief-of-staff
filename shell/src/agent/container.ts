// The `Run` object's control of its container (design-v3 2.4): start it on
// an image tag, send it a step, check it, stop it. Plain functions over the
// object's own state; the `Run` object's steps (its alarm's start and
// deliveries) and `Run.checkImage` (src/objects/run.ts) call them and record
// what they return.
//
//   agentImage(ctx, tag) -> image                  refused for a tag the image map lacks
//   startAgent(ctx, start) -> AgentStarted
//   sendStep(ctx, started, run, step, seq) -> RunSent   the reply (seam 1), or accepted (seam 2)
//   saveBrowserState(ctx)       a browser run's container saves its state through files.cos
//   restoreBrowserState(ctx)    a browser run's new container restores it from files.cos
//   forwardView(ctx, request) -> Response           the remote view's WebSocket, to the image's /v1/view
//   stopAgent(ctx)
//   checkAgentImage(ctx, start) -> ImageCheck       a live check of one tag, start to stop
//
// Starting: the image is the tag's entry in this Worker version's image map
// (`ctx.container.images`, written at release from the kept tags by
// `scripts/agent-images.mjs release-config`), so a tag no kept image has
// cannot start. The five names are routed to their entrypoints, bound to
// this run, and the public internet is switched off, so they are all the
// container can reach.
// The image's own /v1/info must then name the tag it was started as and a
// seam version this Worker speaks; anything else stops it.
//
// Size and internet (design-v3 2.4; T27). A run with Chrome starts at
// standard-1 (1/2 vCPU, 4 GiB): Chrome does not fit beside the agent in
// basic's 1 GiB. A run without one stays at basic. The internet stays off for
// both. `internet` is for T28, which turns it on only for a Chrome run that
// goes out through the user's NodeMaven session; nothing else asks for it.
//
// Scale to zero: a step's container is stopped as soon as the step ends,
// and Cloudflare stops it anyway once this object has been idle for
// IDLE_STOP_MS (setInactivityTimeout). Nothing runs, and nothing is billed,
// between steps ("Charges stop after the container instance goes to sleep",
// containers/platform/pricing/).

import { COS_NAMES, type CosName, type CosProps } from "./names";
import {
  decodeCheckReply,
  decodeInfo,
  decodeRunSent,
  encodeCheckRequest,
  encodeRunRequest,
  SeamMismatch,
  type CheckReply,
  type RunIdentity,
  type RunSent,
  type RunStep,
  type SeamVersion,
} from "./seam";

export const AGENT_PORT = 8080;
// The image answers /v1/info about two seconds after it starts (the smoke
// test, amd64 under emulation); a cold start on Cloudflare is "often… in the
// 1-3 second range" (containers/concepts/architecture/).
export const READY_TIMEOUT_MS = 90_000;
export const IDLE_STOP_MS = 60_000;

// Runs with no browser use the smallest size the agent fits (design-v3 2.4):
// basic, 1/4 vCPU and 1 GiB. Runs with Chrome (T27) use standard-1, 1/2 vCPU
// and 4 GiB.
export type AgentSize = "basic" | "standard-1";
export const NO_BROWSER_SIZE: AgentSize = "basic";
export const BROWSER_SIZE: AgentSize = "standard-1";
export const sizeFor = (browser: boolean): AgentSize => (browser ? BROWSER_SIZE : NO_BROWSER_SIZE);

export interface AgentStart {
  tag: string;
  size: AgentSize;
  // The run the five names answer for, and their entrypoints bound to it
  // (names.ts cosFetchers).
  props: CosProps;
  fetchers: Record<CosName, Fetcher>;
  // T28 only: true for a Chrome run that goes out through the user's
  // NodeMaven session. Off for every other start.
  internet?: boolean;
}

// What the run records on starting (A's `Run` fields): the tag it ran on,
// its prompt label, the seam spoken, the image's ADK and Chrome versions,
// and how long the container took to start.
export interface AgentStarted {
  tag: string;
  seam: SeamVersion;
  prompts: string;
  adk: string;
  chrome: string | null;
  // Milliseconds from `container.start` to the image's first good /v1/info
  // answer, timed here by the Worker: Cloudflare's container API reports no
  // start or ready time (`start()` returns before the container is ready).
  readyMs: number;
}

export class ImageNotInMap extends Error {
  constructor(
    readonly tag: string,
    readonly kept: string[],
  ) {
    super(`image tag ${tag} is not in this Worker version's image map (it has: ${kept.join(", ") || "none"})`);
    this.name = "ImageNotInMap";
  }
}

export class AgentNotReady extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentNotReady";
  }
}

function containerOf(ctx: DurableObjectState): Container {
  if (!ctx.container) throw new AgentNotReady("this object has no container attached");
  return ctx.container;
}

// The image a tag starts: its entry in this Worker version's image map.
// Refused before anything starts for a tag the map lacks, or an object with
// no container attached, so a caller can ask before it meters a start.
export function agentImage(ctx: DurableObjectState, tag: string): string {
  const container = containerOf(ctx);
  const image = container.images[tag];
  if (!image) throw new ImageNotInMap(tag, Object.keys(container.images));
  return image;
}

const agentUrl = (path: string): string => `http://agent${path}`;

async function readyInfo(container: Container, timeoutMs: number, sleep: (ms: number) => Promise<void>): Promise<unknown> {
  const port = container.getTcpPort(AGENT_PORT);
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  for (let wait = 100; Date.now() < deadline; wait = Math.min(wait * 2, 2000)) {
    try {
      const response = await port.fetch(agentUrl("/v1/info"));
      if (response.ok) return await response.json();
      last = `status ${response.status}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await sleep(wait);
  }
  throw new AgentNotReady(`the image did not answer /v1/info within ${timeoutMs / 1000}s: ${last}`);
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function startAgent(
  ctx: DurableObjectState,
  start: AgentStart,
  opts: { readyTimeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; onAnswered?: (readyMs: number) => void } = {},
): Promise<AgentStarted> {
  const image = agentImage(ctx, start.tag);
  const container = containerOf(ctx);
  const now = opts.now ?? Date.now;
  // A container left from an earlier step is never reused: each step starts
  // clean, on the tag the run asks for.
  if (container.running) await container.destroy();
  for (const name of COS_NAMES) await container.interceptOutboundHttp(name, start.fetchers[name]);
  const requested = now();
  container.start({ image, instance: start.size, enableInternet: start.internet === true, labels: { run: start.props.run, tag: start.tag } });
  await container.setInactivityTimeout(IDLE_STOP_MS);
  try {
    const answered = await readyInfo(container, opts.readyTimeoutMs ?? READY_TIMEOUT_MS, opts.sleep ?? pause);
    const readyMs = Math.max(0, now() - requested);
    // Told before the checks below, so an image that answered and was then
    // refused still has its time kept.
    opts.onAnswered?.(readyMs);
    const info = decodeInfo(answered);
    if (info.image !== start.tag) throw new SeamMismatch(`started tag ${start.tag}, but the image says it is ${info.image}`);
    return { tag: start.tag, seam: info.seam, prompts: info.prompts, adk: info.adk, chrome: info.chrome, readyMs };
  } catch (e) {
    await stopAgent(ctx);
    throw e;
  }
}

async function post(container: Container, path: string, body: unknown): Promise<unknown> {
  const response = await container.getTcpPort(AGENT_PORT).fetch(agentUrl(path), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  // 422: the image read the request as no shape of its seam version.
  if (response.status === 422) throw new SeamMismatch(`the image refused the request's shape: ${(await response.text()).slice(0, 300)}`);
  if (!response.ok) throw new AgentNotReady(`the image answered ${path} with status ${response.status}`);
  return response.json();
}

// Sends step `seq`. Seam 1 answers with the step's reply when it ends; seam
// 2 answers at once that it took the step (its reply comes later, over
// sessions.cos), or with a reply that refuses it (busy).
export async function sendStep(ctx: DurableObjectState, started: AgentStarted, run: RunIdentity, step: RunStep, seq: number): Promise<RunSent> {
  const sent = decodeRunSent(started.seam, await post(containerOf(ctx), "/v1/run", encodeRunRequest(started.seam, run, step, seq)));
  if ("accepted" in sent) {
    if (sent.accepted !== seq) throw new SeamMismatch(`step ${seq} sent, step ${sent.accepted} accepted`);
    return sent;
  }
  if (sent.reply.image !== started.tag) throw new SeamMismatch(`step sent to tag ${started.tag}, answered by ${sent.reply.image}`);
  return sent;
}

// A browser run's state across a cold resume (design-v3 2.6): the image
// saves its browser's state, an opaque blob, to files.cos
// (PUT /v1/browser-state), and a new container on a resume restores it from
// there first. The image's side is its browser's, with Chrome (T27).
export async function saveBrowserState(ctx: DurableObjectState): Promise<void> {
  await post(containerOf(ctx), "/v1/browser-state/save", {});
}

export async function restoreBrowserState(ctx: DurableObjectState): Promise<void> {
  await post(containerOf(ctx), "/v1/browser-state/restore", {});
}

// The remote view (design-v3 3.6): the user's WebSocket, forwarded to the
// image's /v1/view as Cloudflare's own example forwards one to a container
// (containers/examples/websocket/: "Return the port response directly to
// preserve the WebSocket upgrade"). The caller has checked the link and the
// user it is bound to (src/objects/view.ts).
export function forwardView(ctx: DurableObjectState, request: Request): Promise<Response> {
  const forwarded = new Request(agentUrl("/v1/view"), request);
  forwarded.headers.delete("host");
  return containerOf(ctx).getTcpPort(AGENT_PORT).fetch(forwarded);
}

export async function stopAgent(ctx: DurableObjectState): Promise<void> {
  if (ctx.container?.running) await ctx.container.destroy();
}

export interface ImageCheck extends AgentStarted {
  // All five names answered, nothing outside them did, and the image is the
  // tag it was started as.
  ok: boolean;
  names: CheckReply["names"];
  internet: CheckReply["internet"];
}

// A live check of one tag: start it, ask it what it can reach, stop it.
export async function checkAgentImage(ctx: DurableObjectState, start: AgentStart): Promise<ImageCheck> {
  const started = await startAgent(ctx, start);
  try {
    const check = decodeCheckReply(started.seam, await post(containerOf(ctx), "/v1/check", encodeCheckRequest(started.seam)));
    const ok =
      check.image === start.tag &&
      COS_NAMES.every((n) => check.names[n]?.status === 200) &&
      Object.values(check.internet).every((r) => r.status === undefined);
    return { ...started, ok, names: check.names, internet: check.internet };
  } finally {
    await stopAgent(ctx);
  }
}
