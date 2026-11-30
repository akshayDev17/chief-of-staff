// The sandbox's Wrangler config (T120, ADR-019; README "The sandbox"), as a
// plain function; scripts/sandbox-config.mjs runs it on the two files.
//
//   sandboxConfig(base, sandbox) -> config   wrangler.jsonc with each top-level
//                                            key of wrangler.sandbox.jsonc in its place
//
// The sandbox is the same code at its own address with its own data, so the
// config it deploys is the real app's with the sandbox's own resources put
// in. It refuses, naming what to change, whenever the result could reach one
// of the real app's resources, take a request outside the sandbox's own
// address, or would run differently from the real app, when its pages
// would not say they are the sandbox's, and when its NodeMaven key and
// sub-users would not be named as its own.

type Raw = Record<string, unknown>;
type Entry = Record<string, unknown>;

// What the sandbox takes from wrangler.jsonc as it is: the code and how it
// runs, nothing that names a resource or an address. Only the keys
// wrangler.jsonc has today; one is added here when it first appears. Every
// other key in wrangler.jsonc must be replaced by wrangler.sandbox.jsonc, so
// anything the real app adds later (an R2 bucket, a queue, a binding to
// another Worker) stops the sandbox's deploy until the sandbox has its own.
// wrangler.sandbox.jsonc may set none of these: its own `durable_objects`
// could bind the real app's objects by `script_name`.
const TAKEN_AS_IS = new Set(["main", "compatibility_date", "workers_dev", "vars", "dev", "durable_objects", "triggers", "version_metadata"]);

const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

// The sandbox's own address and container application. A branch is deployed
// to the sandbox before anyone has reviewed it, so these are held here and
// not read from wrangler.sandbox.jsonc. A route is one of these three
// patterns and no other: a pattern on another host, with a wildcard host or
// on a shorter or different path would take requests meant for the real app
// or the site. The `*` form is the committed one, the only pattern that also
// matches `/sandbox/chief-of-staff?<query>` (wrangler.jsonc, "routes").
const SANDBOX_ADDRESS = "akshayprabhakant.com/sandbox/chief-of-staff";
const SANDBOX_ROUTES = new Set([SANDBOX_ADDRESS, `${SANDBOX_ADDRESS}*`, `${SANDBOX_ADDRESS}/*`]);
const SANDBOX_CONTAINER = "sandbox-agent";

const entries = (value: unknown): Entry[] => (Array.isArray(value) ? value.filter((e): e is Entry => typeof e === "object" && e !== null) : []);
const strings = (values: unknown[]): string[] => values.filter((v): v is string => typeof v === "string" && v !== "");

// The values that name a resource, for each key that holds one: none of the
// sandbox's may be the real app's.
const NAMES: Record<string, (value: unknown) => string[]> = {
  name: (v) => strings([v]),
  routes: (v) => strings((Array.isArray(v) ? v : []).map((r) => (typeof r === "string" ? r : (r as Entry | null)?.pattern))),
  d1_databases: (v) => strings(entries(v).flatMap((d) => [d.database_id, d.database_name, d.preview_database_id])),
  r2_buckets: (v) => strings(entries(v).flatMap((b) => [b.bucket_name, b.preview_bucket_name])),
  containers: (v) => strings(entries(v).map((c) => c.name)),
  define: (v) => strings([(v as Entry | null)?.COS_BASE_PATH]),
};

// A container or Durable Object class with its name and image map left out:
// what must match between the two deployments.
const withoutNames = (value: unknown): string =>
  JSON.stringify(entries(value).map(({ name: _name, images: _images, ...rest }) => rest));
const classes = (value: unknown): string =>
  JSON.stringify(
    Object.entries((value as Record<string, Entry> | undefined) ?? {})
      .map(([cls, { container: _container, ...rest }]) => [cls, rest])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );

// A define constant's text: the define value is a JavaScript string
// literal, so a value that is not a JSON string reads as no text.
const definedText = (define: unknown, constant: string): string => {
  const literal = (define as Entry | null | undefined)?.[constant];
  if (typeof literal !== "string") return "";
  try {
    const text: unknown = JSON.parse(literal);
    return typeof text === "string" ? text.trim() : "";
  } catch {
    return "";
  }
};

// A NodeMaven sub-user's name is 9 to 100 letters, digits or underscores,
// and the app's is the prefix and then 24 random lowercase letters and
// digits (src/nodemaven/gate.ts). A prefix ending in an underscore keeps
// the two deployments' names apart even when one prefix starts with the
// other ("cos_" and "cos_sbx_"): the random part never holds an underscore.
const SUB_USER_RANDOM_LENGTH = 24;
const subUserPrefixProblem = (prefix: string): string | null => {
  if (!/^[A-Za-z0-9_]*_$/.test(prefix)) return "is not letters, digits and underscores ending in an underscore";
  if (prefix.length + SUB_USER_RANDOM_LENGTH > 100) return `is longer than ${100 - SUB_USER_RANDOM_LENGTH} characters`;
  return null;
};

export function sandboxConfig(base: Raw, sandbox: Raw): Raw {
  const problems: string[] = [];

  for (const key of Object.keys(sandbox)) {
    if (!(key in base)) problems.push(`wrangler.sandbox.jsonc sets "${key}", which wrangler.jsonc does not have: the sandbox runs the real app's config, with only its own resources put in`);
  }
  for (const key of Object.keys(sandbox)) {
    if (TAKEN_AS_IS.has(key)) problems.push(`wrangler.sandbox.jsonc sets "${key}", which the sandbox takes from wrangler.jsonc as it is: it puts in only its own resources and address`);
  }
  for (const key of Object.keys(base)) {
    if (!TAKEN_AS_IS.has(key) && !(key in sandbox)) problems.push(`wrangler.jsonc has "${key}" and wrangler.sandbox.jsonc does not replace it: the sandbox would share it with the real app`);
  }
  for (const [key, names] of Object.entries(NAMES)) {
    if (!(key in sandbox)) continue;
    const real = new Set(names(base[key]));
    for (const name of names(sandbox[key])) if (real.has(name)) problems.push(`wrangler.sandbox.jsonc "${key}" names ${name}, the real app's own`);
  }
  for (const binding of entries((base.durable_objects as Entry | undefined)?.bindings)) {
    if (binding.script_name !== undefined) problems.push(`the Durable Object binding ${String(binding.name)} is another Worker's (${String(binding.script_name)}): the sandbox would share its objects`);
  }
  if (entries(sandbox.d1_databases).some((d) => d.database_id === PLACEHOLDER_ID)) {
    problems.push("wrangler.sandbox.jsonc still has the placeholder database_id: the sandbox's D1 database is not created yet (README \"The sandbox\")");
  }
  for (const route of "routes" in sandbox ? [sandbox.routes].flat() : []) {
    const pattern = typeof route === "string" ? route : (route as Entry | null)?.pattern;
    if (typeof pattern !== "string") problems.push("wrangler.sandbox.jsonc \"routes\" has a route with no pattern: the sandbox's route is written out, so it can be checked");
    else if (!SANDBOX_ROUTES.has(pattern)) problems.push(`wrangler.sandbox.jsonc "routes" has ${pattern}, which is not the sandbox's own address: only ${[...SANDBOX_ROUTES].join(", ")}`);
  }
  for (const container of entries(sandbox.containers)) {
    if (container.name !== SANDBOX_CONTAINER) problems.push(`wrangler.sandbox.jsonc "containers" names ${String(container.name)}, not the sandbox's own ${SANDBOX_CONTAINER}`);
  }
  for (const [cls, declared] of Object.entries((sandbox.exports as Record<string, Entry | null> | undefined) ?? {})) {
    const container = declared?.container;
    if (container !== undefined && container !== SANDBOX_CONTAINER) problems.push(`wrangler.sandbox.jsonc "exports" has ${cls} start the container ${String(container)}: the sandbox starts only its own, ${SANDBOX_CONTAINER}`);
  }
  if ("containers" in sandbox && withoutNames(sandbox.containers) !== withoutNames(base.containers)) {
    problems.push("wrangler.sandbox.jsonc \"containers\" differ from wrangler.jsonc's in more than their names");
  }
  const defined = (value: unknown): string => JSON.stringify(Object.keys((value as Entry | undefined) ?? {}).sort());
  if ("define" in sandbox && defined(sandbox.define) !== defined(base.define)) {
    problems.push("wrangler.sandbox.jsonc \"define\" names other constants than wrangler.jsonc's: give the sandbox its own value for each");
  }
  // The sandbox's every page says it is the sandbox (src/deployment-mark.ts).
  if (definedText(sandbox.define, "COS_DEPLOYMENT_LABEL") === "") {
    problems.push("wrangler.sandbox.jsonc \"define\" gives no COS_DEPLOYMENT_LABEL: the sandbox's pages must say they are the sandbox's");
  }
  // The sandbox's NodeMaven key and sub-users are named as its own
  // (src/nodemaven/api.ts), so on an account the real app shares neither
  // deployment's can be taken for the other's.
  const keyName = definedText(sandbox.define, "COS_NODEMAVEN_KEY_NAME");
  if (keyName === "") problems.push("wrangler.sandbox.jsonc \"define\" gives no COS_NODEMAVEN_KEY_NAME: the sandbox's NodeMaven key must be named as its own");
  else if (keyName === definedText(base.define, "COS_NODEMAVEN_KEY_NAME")) problems.push(`wrangler.sandbox.jsonc COS_NODEMAVEN_KEY_NAME is ${keyName}, the real app's own NodeMaven key's name`);
  const prefix = definedText(sandbox.define, "COS_NODEMAVEN_SUBUSER_PREFIX");
  const realPrefix = definedText(base.define, "COS_NODEMAVEN_SUBUSER_PREFIX");
  const prefixProblem = subUserPrefixProblem(prefix);
  const realPrefixProblem = subUserPrefixProblem(realPrefix);
  if (prefix === "") problems.push("wrangler.sandbox.jsonc \"define\" gives no COS_NODEMAVEN_SUBUSER_PREFIX: the sandbox's NodeMaven sub-users must be named as its own");
  else if (prefixProblem) problems.push(`wrangler.sandbox.jsonc COS_NODEMAVEN_SUBUSER_PREFIX ${prefix} ${prefixProblem}: NodeMaven takes 9 to 100 letters, digits or underscores`);
  else if (prefix === realPrefix) problems.push(`wrangler.sandbox.jsonc COS_NODEMAVEN_SUBUSER_PREFIX is ${prefix}, the real app's own NodeMaven sub-users' prefix`);
  if (realPrefixProblem) problems.push(`wrangler.jsonc COS_NODEMAVEN_SUBUSER_PREFIX ${realPrefix || "(none)"} ${realPrefixProblem}: the sandbox's sub-users could not be told from the real app's`);
  if ("exports" in sandbox && classes(sandbox.exports) !== classes(base.exports)) {
    problems.push("wrangler.sandbox.jsonc \"exports\" declare other classes than wrangler.jsonc, or the same ones differently: only the container a class starts may differ");
  }

  if (problems.length) throw new Error(problems.join("\n"));
  return { ...base, ...sandbox };
}
