// The `Run` object's control of its container, against a stand-in for
// Cloudflare's container API: it starts only a tag in the image map, routes
// the five names before starting with the internet off, checks the image is
// the tag it meant, and stops the container when the step ends.
import { describe, expect, it } from "vitest";
import { AgentNotReady, checkAgentImage, forwardView, IDLE_STOP_MS, ImageNotInMap, sendStep, sizeFor, startAgent, stopAgent, type AgentStart } from "../src/agent/container";
import { COS_NAMES, cosFetchers, type CosName } from "../src/agent/names";
import { SeamMismatch } from "../src/agent/seam";
import v1Finished from "../../testdata/seam/v1/run-finished.reply.json";
import v1Check from "../../testdata/seam/v1/check.reply.json";
import v2Accepted from "../../testdata/seam/v2/run-accepted.reply.json";
import { CHROME, fakeContainer, IMAGE_MAP as MAP } from "./fake-container";

const fetchers = Object.fromEntries(COS_NAMES.map((n) => [n, { name: n } as unknown as Fetcher])) as Record<CosName, Fetcher>;
const start = (tag: string): AgentStart => ({ tag, size: "basic", props: { run: "run-0001", object: "obj-1", user: "user-0001" }, fetchers });
const fast = { readyTimeoutMs: 1000, sleep: async () => {} };

describe("starting the agent", () => {
  it("starts the tag's image from the map, with the five names routed first and the internet off", async () => {
    const { ctx, calls } = fakeContainer(MAP, () => ({}));
    const started = await startAgent(ctx, start("agent-v0.1.0-1"), fast);
    expect(started).toEqual({ tag: "agent-v0.1.0-1", seam: 1, prompts: "prompts-v1", adk: "2.15.0", chrome: null, readyMs: expect.any(Number) });
    const startAt = calls.findIndex((c) => c[0] === "start");
    expect(calls.slice(0, startAt).map((c) => c[1])).toEqual([...COS_NAMES]);
    expect(calls.slice(0, startAt).map((c) => c[2])).toEqual(COS_NAMES.map((n) => fetchers[n]));
    expect(calls[startAt]![1]).toEqual({ image: MAP["agent-v0.1.0-1"], instance: "basic", enableInternet: false, labels: { run: "run-0001", tag: "agent-v0.1.0-1" } });
    expect(calls).toContainEqual(["setInactivityTimeout", IDLE_STOP_MS]);
  });

  it("starts a run with Chrome at standard-1, still with the internet off, and records the image's Chrome", async () => {
    expect(sizeFor(true)).toBe("standard-1");
    expect(sizeFor(false)).toBe("basic");
    const { ctx, calls } = fakeContainer(MAP, () => ({}), { seam: 2 });
    const started = await startAgent(ctx, { ...start("agent-v0.1.0-1"), size: sizeFor(true) }, fast);
    expect(started).toMatchObject({ seam: 2, adk: "2.15.0", chrome: CHROME });
    expect(calls.find((c) => c[0] === "start")![1]).toMatchObject({ instance: "standard-1", enableInternet: false });
  });

  it("turns the internet on only when the start asks for it (T28's NodeMaven session)", async () => {
    const { ctx, calls } = fakeContainer(MAP, () => ({}), { seam: 2 });
    await startAgent(ctx, { ...start("agent-v0.1.0-1"), size: "standard-1", internet: true }, fast);
    expect(calls.find((c) => c[0] === "start")![1]).toMatchObject({ enableInternet: true });
  });

  it("starts the previous tag just as well: every kept tag is in the map", async () => {
    const { ctx } = fakeContainer(MAP, () => ({}));
    expect((await startAgent(ctx, start("agent-v0.1.0-2"), fast)).tag).toBe("agent-v0.1.0-2");
  });

  it("refuses a tag not in this Worker version's map, starting nothing", async () => {
    const { ctx, calls } = fakeContainer(MAP, () => ({}));
    await expect(startAgent(ctx, start("agent-v0.0.9-1"), fast)).rejects.toThrow(ImageNotInMap);
    expect(calls).toEqual([]);
  });

  it("times the start from the start request to the image's first good answer, its unanswered probes included", async () => {
    // The clock moves 1 s with each read, and 700 ms with each wait between
    // the image's three unanswered probes and its answer.
    let clock = 10_000;
    const now = () => (clock += 1000);
    const slow = fakeContainer(MAP, () => ({}), { notReadyFor: 3 });
    const started = await startAgent(slow.ctx, start("agent-v0.1.0-1"), { readyTimeoutMs: 1000, now, sleep: async () => void (clock += 700) });
    // Read at the request (11 000) and at the answer (11 000 + 3 × 700 + 1000).
    expect(started.readyMs).toBe(3 * 700 + 1000);
  });

  it("waits for the image to answer, and stops one that says it is another tag", async () => {
    const slow = fakeContainer(MAP, () => ({}), { notReadyFor: 3 });
    expect((await startAgent(slow.ctx, start("agent-v0.1.0-1"), fast)).tag).toBe("agent-v0.1.0-1");
    const wrong = fakeContainer(MAP, () => ({}), { infoTag: "agent-v0.1.0-2" });
    await expect(startAgent(wrong.ctx, start("agent-v0.1.0-1"), fast)).rejects.toThrow(SeamMismatch);
    expect(wrong.isRunning()).toBe(false);
  });

  it("tells when the image answered, before it checks the answer, but never when it does not answer", async () => {
    const told: number[] = [];
    const wrong = fakeContainer(MAP, () => ({}), { infoTag: "agent-v0.1.0-2" });
    await expect(startAgent(wrong.ctx, start("agent-v0.1.0-1"), { ...fast, onAnswered: (ms) => told.push(ms) })).rejects.toThrow(SeamMismatch);
    expect(told).toHaveLength(1);
    const silent = fakeContainer(MAP, () => ({}), { notReadyFor: Infinity });
    await expect(startAgent(silent.ctx, start("agent-v0.1.0-1"), { ...fast, onAnswered: (ms) => told.push(ms) })).rejects.toThrow(AgentNotReady);
    expect(told).toHaveLength(1);
  });
});

describe("a run's step", () => {
  it("is sent in the image's seam, and the container stops when asked", async () => {
    const { ctx, calls, isRunning } = fakeContainer(MAP, () => v1Finished);
    const started = await startAgent(ctx, start("agent-v0.1.0-1"), fast);
    const sent = await sendStep(ctx, started, { id: "run-0001", user: "user-0001", type: "proof" }, { start: { text: "Which fact?" } }, 1);
    expect(sent).toMatchObject({ reply: { outcome: "finished", text: "Used SQL daily for 4 years" } });
    expect(calls.find((c) => c[0] === "post")).toEqual(["post", 8080, "/v1/run", { seam: 1, run: { id: "run-0001", user: "user-0001", type: "proof" }, start: { text: "Which fact?" } }]);
    await stopAgent(ctx);
    expect(isRunning()).toBe(false);
  });

  it("is accepted by a seam 2 image, naming its step, and keeps running there", async () => {
    const { ctx, calls, isRunning } = fakeContainer(MAP, (_, body) => ({ ...v2Accepted, image: "agent-v0.1.0-1", step: (body as { step: number }).step }), { seam: 2 });
    const started = await startAgent(ctx, start("agent-v0.1.0-1"), fast);
    expect(await sendStep(ctx, started, { id: "run-0001", user: "user-0001", type: "proof" }, { start: { text: "Which fact?" } }, 4)).toEqual({ accepted: 4 });
    expect(calls.find((c) => c[0] === "post")![3]).toEqual({ seam: 2, run: { id: "run-0001", user: "user-0001", type: "proof" }, step: 4, start: { text: "Which fact?" } });
    expect(isRunning()).toBe(true);
  });

  it("refuses an image that accepts another step than the one sent", async () => {
    const { ctx } = fakeContainer(MAP, () => ({ ...v2Accepted, image: "agent-v0.1.0-1", step: 9 }), { seam: 2 });
    const started = await startAgent(ctx, start("agent-v0.1.0-1"), fast);
    await expect(sendStep(ctx, started, { id: "r", user: "u", type: "proof" }, { start: { text: "x" } }, 4)).rejects.toThrow(SeamMismatch);
  });

  it("refuses a reply from another tag than the one started", async () => {
    const { ctx } = fakeContainer(MAP, () => ({ ...v1Finished, image: "agent-v0.1.0-2" }));
    const started = await startAgent(ctx, start("agent-v0.1.0-1"), fast);
    await expect(sendStep(ctx, started, { id: "r", user: "u", type: "proof" }, { start: { text: "x" } }, 1)).rejects.toThrow(SeamMismatch);
  });
});

describe("the remote view", () => {
  it("forwards the user's WebSocket to the image's /v1/view, without the Worker's host", async () => {
    let seen: Request | undefined;
    const { ctx } = fakeContainer(MAP, () => ({}), { seam: 2, view: (r) => ((seen = r), new Response("upgraded", { status: 200 })) });
    await startAgent(ctx, start("agent-v0.1.0-1"), fast);
    const response = await forwardView(ctx, new Request("https://example.com/view/socket?k=abc", { headers: { upgrade: "websocket", host: "example.com" } }));
    expect(await response.text()).toBe("upgraded");
    expect(new URL(seen!.url).pathname).toBe("/v1/view");
    expect(seen!.headers.get("upgrade")).toBe("websocket");
    expect(seen!.headers.get("host")).toBeNull();
  });
});

describe("an image check", () => {
  it("passes when all five names answer and nothing outside them does, and stops the container", async () => {
    const { ctx, isRunning } = fakeContainer(MAP, () => v1Check);
    const check = await checkAgentImage(ctx, start("agent-v0.1.0-1"));
    expect(check).toMatchObject({ tag: "agent-v0.1.0-1", ok: true, prompts: "prompts-v1" });
    expect(isRunning()).toBe(false);
  });

  it("fails when a name does not answer, or the outside does", async () => {
    const missing = fakeContainer(MAP, () => ({ ...v1Check, names: { ...v1Check.names, "models.cos": { status: null, error: "timed out" } } }));
    expect((await checkAgentImage(missing.ctx, start("agent-v0.1.0-1"))).ok).toBe(false);
    const leaky = fakeContainer(MAP, () => ({ ...v1Check, internet: { "example.com": { status: 200, error: null } } }));
    expect((await checkAgentImage(leaky.ctx, start("agent-v0.1.0-1"))).ok).toBe(false);
  });
});

describe("the five names' fetchers", () => {
  it("binds each name's entrypoint to the run", () => {
    const bound: Array<[string, unknown]> = [];
    const exports = Object.fromEntries(
      ["SessionsCos", "HubCos", "VaultCos", "ModelsCos", "FilesCos"].map((e) => [e, (opts: { props: unknown }) => (bound.push([e, opts.props]), { e } as unknown as Fetcher)]),
    );
    const props = { run: "run-0001", object: "obj-1", user: "user-0001" };
    const out = cosFetchers(exports, props);
    expect(Object.keys(out)).toEqual([...COS_NAMES]);
    expect(bound).toEqual(["SessionsCos", "HubCos", "VaultCos", "ModelsCos", "FilesCos"].map((e) => [e, props]));
    expect(() => cosFetchers({}, props)).toThrow(/exports no SessionsCos/);
  });
});
