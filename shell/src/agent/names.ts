// The five names a run's container reaches (design-v3 2.4), and the
// entrypoint that answers each. The container makes plain HTTP requests to
// http://<name>/...; the `Run` object routes each name to its entrypoint
// with Cloudflare's outbound intercept, and starts the container with the
// public internet switched off, so these five are all it can reach
// ("When `enableInternet` is `false`, only traffic that an intercept handles
// can leave the container", containers/configuration/outbound-traffic/).
//
// Each entrypoint is given the run it serves as props when the intercept is
// registered ("Pass per-instance values, such as the Durable Object ID, in
// `props`", containers/configuration/workers-connections/), so it answers
// only for that run and that run's user: nothing the container sends can
// name another.

export const COS_NAMES = ["sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos"] as const;
export type CosName = (typeof COS_NAMES)[number];

// The name of each entrypoint class, as the Worker exports it (src/index.ts),
// so `ctx.exports[COS_ENTRYPOINTS[name]]` is its loopback binding.
export const COS_ENTRYPOINTS: Record<CosName, string> = {
  "sessions.cos": "SessionsCos",
  "hub.cos": "HubCos",
  "vault.cos": "VaultCos",
  "models.cos": "ModelsCos",
  "files.cos": "FilesCos",
};

// The run an entrypoint serves, fixed when its intercept is registered.
// `object` is the run's `Run` object id, so sessions.cos reaches that object
// and no other. A check run (an image check, no user) has no `user`: every
// name then answers its ping and refuses everything else.
export interface CosProps {
  run: string;
  object: string;
  user?: string;
}

type Loopback = (opts: { props: CosProps }) => Fetcher;

// One fetcher per name, each bound to this run.
export function cosFetchers(exports: Record<string, unknown>, props: CosProps): Record<CosName, Fetcher> {
  const out = {} as Record<CosName, Fetcher>;
  for (const name of COS_NAMES) {
    const entrypoint = exports[COS_ENTRYPOINTS[name]] as Loopback | undefined;
    if (typeof entrypoint !== "function") throw new Error(`the Worker exports no ${COS_ENTRYPOINTS[name]} for ${name}`);
    out[name] = entrypoint({ props });
  }
  return out;
}
