// A stand-in for Cloudflare's container API (`ctx.container`), for tests of
// the `Run` object's control of its container: an image map, a start that
// records its options, and an image that answers /v1/info as the tag it was
// started as and every other request with `answer(path, body)`, which may
// take its time, as a real step does (calling the run's sessions.cos on the
// way, for one).

export type Call = [string, ...unknown[]];

export const IMAGE_MAP = {
  "agent-v0.1.0-1": "registry.cloudflare.com/acct/chief-of-staff-agent@sha256:aaa",
  "agent-v0.1.0-2": "registry.cloudflare.com/acct/chief-of-staff-agent@sha256:bbb",
};

// A seam 2 image's Chrome, as its /v1/info names it.
export const CHROME = "159.0.8154.6";

export function fakeContainer(
  images: Record<string, string>,
  answer: (path: string, body: unknown) => unknown | Promise<unknown>,
  opts: { infoTag?: string; notReadyFor?: number; seam?: 1 | 2; view?: (request: Request) => Response | Promise<Response> } = {},
) {
  const calls: Call[] = [];
  let running = false;
  let started: ContainerStartupOptions | undefined;
  let probes = 0;
  const container = {
    get running() {
      return running;
    },
    images,
    start(o: ContainerStartupOptions) {
      calls.push(["start", o]);
      started = o;
      running = true;
    },
    async destroy() {
      calls.push(["destroy"]);
      running = false;
    },
    async setInactivityTimeout(ms: number) {
      calls.push(["setInactivityTimeout", ms]);
    },
    async interceptOutboundHttp(host: string, fetcher: Fetcher) {
      calls.push(["intercept", host, fetcher]);
    },
    getTcpPort(port: number) {
      return {
        fetch: async (input: string | Request, init?: RequestInit) => {
          if (!running) throw new Error("container is not running");
          const url = typeof input === "string" ? input : input.url;
          const path = new URL(url).pathname;
          if (path === "/v1/view" && typeof input !== "string") {
            calls.push(["view", port, url]);
            return opts.view ? opts.view(input) : new Response("no view", { status: 404 });
          }
          if (path === "/v1/info") {
            if (probes++ < (opts.notReadyFor ?? 0)) throw new Error("connection refused");
            const seam = opts.seam ?? 1;
            const image = opts.infoTag ?? Object.keys(images).find((t) => images[t] === (started as { image: string }).image);
            return Response.json({ seam, image, prompts: "prompts-v1", adk: "2.15.0", ...(seam >= 2 ? { chrome: CHROME } : {}) });
          }
          calls.push(["post", port, path, JSON.parse(String(init?.body))]);
          return Response.json(await answer(path, JSON.parse(String(init?.body))));
        },
      };
    },
  };
  return { container: container as unknown as Container, ctx: { container } as unknown as DurableObjectState, calls, isRunning: () => running };
}
