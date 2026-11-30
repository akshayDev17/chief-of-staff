// The sandbox's Wrangler config (T120, ADR-019; README "The sandbox"), as a
// plain function; scripts/sandbox-config.mjs runs it on the two files.
//
//   sandboxConfig(base, sandbox) -> config   wrangler.jsonc with each top-level
//                                            key of wrangler.sandbox.jsonc in its place
//
// The sandbox is the same code at its own address with its own data, so the
// config it deploys is the real app's with the sandbox's own resources put
// in. It refuses, naming what to change, whenever the result could reach one
// of the real app's resources or would run differently from the real app.

type Raw = Record<string, unknown>;
type Entry = Record<string, unknown>;

// What the sandbox takes from wrangler.jsonc as it is: the code and how it
// runs, nothing that names a resource or an address. Every other key in
// wrangler.jsonc must be replaced by wrangler.sandbox.jsonc, so a resource the
// real app adds later (an R2 bucket, a queue, a binding to another Worker)
// stops the sandbox's deploy until the sandbox has its own.
const TAKEN_AS_IS = new Set([
  "$schema",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "workers_dev",
  "vars",
  "dev",
  "durable_objects",
  "triggers",
  "version_metadata",
  "observability",
  "limits",
  "placement",
]);

const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

const entries = (value: unknown): Entry[] => (Array.isArray(value) ? value.filter((e): e is Entry => typeof e === "object" && e !== null) : []);
const strings = (values: unknown[]): string[] => values.filter((v): v is string => typeof v === "string" && v !== "");

// The values that name a resource, for each key that holds one: none of the
// sandbox's may be the real app's.
const NAMES: Record<string, (value: unknown) => string[]> = {
  name: (v) => strings([v]),
  routes: (v) => strings((Array.isArray(v) ? v : []).map((r) => (typeof r === "string" ? r : (r as Entry | null)?.pattern))),
  d1_databases: (v) => strings(entries(v).flatMap((d) => [d.database_id, d.database_name, d.preview_database_id])),
  r2_buckets: (v) => strings(entries(v).flatMap((b) => [b.bucket_name, b.preview_bucket_name])),
  kv_namespaces: (v) => strings(entries(v).flatMap((k) => [k.id, k.preview_id])),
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

export function sandboxConfig(base: Raw, sandbox: Raw): Raw {
  const problems: string[] = [];

  for (const key of Object.keys(sandbox)) {
    if (!(key in base)) problems.push(`wrangler.sandbox.jsonc sets "${key}", which wrangler.jsonc does not have: the sandbox runs the real app's config, with only its own resources put in`);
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
  if ("containers" in sandbox && withoutNames(sandbox.containers) !== withoutNames(base.containers)) {
    problems.push("wrangler.sandbox.jsonc \"containers\" differ from wrangler.jsonc's in more than their names");
  }
  const defined = (value: unknown): string => JSON.stringify(Object.keys((value as Entry | undefined) ?? {}).sort());
  if ("define" in sandbox && defined(sandbox.define) !== defined(base.define)) {
    problems.push("wrangler.sandbox.jsonc \"define\" names other constants than wrangler.jsonc's: give the sandbox its own value for each");
  }
  if ("exports" in sandbox && classes(sandbox.exports) !== classes(base.exports)) {
    problems.push("wrangler.sandbox.jsonc \"exports\" declare other classes than wrangler.jsonc, or the same ones differently: only the container a class starts may differ");
  }

  if (problems.length) throw new Error(problems.join("\n"));
  return { ...base, ...sandbox };
}
