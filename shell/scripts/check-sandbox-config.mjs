#!/usr/bin/env node
// `make release-deploy-check` (part of `make test`): runs
// scripts/sandbox-config.mjs for real on copies of the repository's own
// wrangler.jsonc and wrangler.sandbox.jsonc, and checks that it refuses while
// the sandbox's database id is the placeholder, writes the real app's config
// with the sandbox's own Worker, path, page label, NodeMaven names, route,
// database and container once it is not, and refuses a resource the real
// app adds that the sandbox does not replace, any of the real app's own
// names, a sandbox with no page label, a real app with one, a sandbox whose NodeMaven key name or
// sub-user prefix is missing or the real app's, a sandbox that would run
// other classes, a route that could match a path outside the sandbox's own,
// a class that would start any container but the sandbox's own, and a
// sandbox file that restates a key it takes as it is, such as
// `durable_objects` bound to the real app's objects. It also runs
// scripts/container-applications.mjs with a
// stand-in `npx`: on the real app's config it names this app's and the
// sandbox's applications and no other, and on the sandbox's config it prints
// nothing and reads nothing. These check the scripts' rules only: that the
// deployed sandbox shares nothing with the real app is shown live (README
// "The sandbox"). No account is touched.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { experimental_readRawConfig } from "wrangler";

const shell = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(shell, "scripts", "sandbox-config.mjs");
const fail = (message) => {
  console.error(`check-sandbox-config: ${message}`);
  process.exit(1);
};

const base = experimental_readRawConfig({ config: join(shell, "wrangler.jsonc") }).rawConfig;
const sandbox = experimental_readRawConfig({ config: join(shell, "wrangler.sandbox.jsonc") }).rawConfig;
const created = {
  ...sandbox,
  d1_databases: sandbox.d1_databases.map((d) => ({ ...d, database_id: "22222222-2222-2222-2222-222222222222" })),
};

const dir = mkdtempSync(join(tmpdir(), "cos-sandbox-config-"));
try {
  const out = join(dir, "wrangler.sandbox.json");
  const run = (baseConfig, sandboxConfig) => {
    writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(baseConfig));
    writeFileSync(join(dir, "wrangler.sandbox.jsonc"), JSON.stringify(sandboxConfig));
    rmSync(out, { force: true });
    return spawnSync("node", [script, out], { cwd: dir, encoding: "utf8" });
  };
  const refused = (what, result, words) => {
    if (result.status === 0 || !result.stderr.includes(words)) fail(`${what} was not refused with "${words}": ${result.stderr}`);
    if (existsSync(out)) fail(`${what}: it wrote a config anyway`);
  };

  // The repository's own files, as they are.
  writeFileSync(join(dir, "wrangler.jsonc"), readFileSync(join(shell, "wrangler.jsonc")));
  writeFileSync(join(dir, "wrangler.sandbox.jsonc"), readFileSync(join(shell, "wrangler.sandbox.jsonc")));
  const asCommitted = spawnSync("node", [script, out], { cwd: dir, encoding: "utf8" });
  const placeholder = sandbox.d1_databases.some((d) => d.database_id === "00000000-0000-0000-0000-000000000000");
  if (placeholder) refused("the committed placeholder database id", asCommitted, "placeholder database_id");
  else if (asCommitted.status !== 0) fail(`the committed files were refused: ${asCommitted.stderr}`);

  const written = run(base, created);
  if (written.status !== 0) fail(`a created sandbox database was refused: ${written.stderr}`);
  const config = JSON.parse(readFileSync(out, "utf8"));
  const expect = (what, got, want) => JSON.stringify(got) === JSON.stringify(want) || fail(`${what} is ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  expect("name", config.name, "chief-of-staff-shell-sandbox");
  expect("define", config.define, {
    COS_BASE_PATH: '"/sandbox/chief-of-staff"',
    COS_DEPLOYMENT_LABEL: '"Sandbox"',
    COS_NODEMAVEN_KEY_NAME: '"chief-of-staff-sandbox"',
    COS_NODEMAVEN_SUBUSER_PREFIX: '"cos_sbx_"',
  });
  expect("the real app's NodeMaven names", [base.define.COS_NODEMAVEN_KEY_NAME, base.define.COS_NODEMAVEN_SUBUSER_PREFIX], ['"chief-of-staff"', '"cos_"']);
  expect("routes", config.routes.map((r) => r.pattern), ["akshayprabhakant.com/sandbox/chief-of-staff*"]);
  expect("database", config.d1_databases.map((d) => d.database_name), ["chief-of-staff-sandbox"]);
  expect("containers", config.containers.map((c) => c.name), ["sandbox-agent"]);
  expect("Run's container", config.exports.Run.container, "sandbox-agent");
  for (const key of ["main", "compatibility_date", "vars", "triggers", "durable_objects", "version_metadata"]) expect(key, config[key], base[key]);

  // Whose each container application is: the real app's deploy names its
  // own and the sandbox's; the sandbox's deploy passes none and lists none.
  const listed = join(dir, "npx-called");
  const apps = [{ id: "a1b2", name: base.exports.Run.container }, { id: "c3d4", name: config.exports.Run.container }, { id: "e5f6", name: "another-app" }];
  writeFileSync(join(dir, "npx"), `#!/usr/bin/env bash\ntouch "${listed}"\ncat <<'JSON'\n${JSON.stringify(apps)}\nJSON\n`);
  chmodSync(join(dir, "npx"), 0o755);
  const applications = (env) => {
    rmSync(listed, { force: true });
    const { SHELL_CONFIG: _, ...rest } = process.env;
    return spawnSync("node", [join(shell, "scripts", "container-applications.mjs")], { cwd: dir, encoding: "utf8", env: { ...rest, PATH: `${dir}:${process.env.PATH}`, ...env } });
  };
  const real = applications({});
  if (real.status !== 0) fail(`the real app's container applications were not read: ${real.stderr}`);
  expect("the real app's container applications", real.stdout, "a1b2=this,c3d4=sandbox\n");
  const none = applications({ SHELL_CONFIG: out });
  if (none.status !== 0) fail(`the sandbox's container applications failed: ${none.stderr}`);
  expect("the sandbox's container applications", none.stdout, "\n");
  if (existsSync(listed)) fail("the sandbox's deploy listed the account's container applications");

  refused("an R2 bucket only the real app names", run({ ...base, r2_buckets: [{ binding: "FILES", bucket_name: "chief-of-staff-files" }] }, created), '"r2_buckets" and wrangler.sandbox.jsonc does not replace it');
  refused("the real app's database", run(base, { ...created, d1_databases: base.d1_databases }), "names chief-of-staff, the real app's own");
  refused("the real app's route", run(base, { ...created, routes: base.routes }), '"routes" names akshayprabhakant.com/chief-of-staff*');
  refused("the real app's path", run(base, { ...created, define: base.define }), '"define" names "/chief-of-staff"');
  refused("the real app's container", run(base, { ...created, containers: base.containers }), '"containers" names agent');
  // Every sandbox page says it is the sandbox's (src/deployment-mark.ts).
  for (const label of ['""', '"  "', "Sandbox", "undefined"]) {
    refused(`a sandbox label of ${label}`, run(base, { ...created, define: { ...created.define, COS_DEPLOYMENT_LABEL: label } }), "gives no COS_DEPLOYMENT_LABEL");
  }
  // Only the sandbox has a deployment label: the sandbox-only run sweep
  // keys on it (src/agent/sandbox-runs.ts).
  for (const label of ['"Staging"', '" "', "undefined"]) {
    refused(`a real app label of ${label}`, run({ ...base, define: { ...base.define, COS_DEPLOYMENT_LABEL: label } }, created), `wrangler.jsonc "define" gives COS_DEPLOYMENT_LABEL ${label}, not the empty string: only the sandbox has a deployment label`);
  }
  // The sandbox's NodeMaven key and sub-users are named as its own
  // (src/nodemaven/api.ts), never as the real app's.
  const defining = (constant, value) => run(base, { ...created, define: { ...created.define, [constant]: value } });
  for (const name of ['""', "undefined", "chief-of-staff-sandbox"]) {
    refused(`a sandbox key name of ${name}`, defining("COS_NODEMAVEN_KEY_NAME", name), "gives no COS_NODEMAVEN_KEY_NAME");
  }
  refused("the real app's key name", defining("COS_NODEMAVEN_KEY_NAME", '"chief-of-staff"'), "COS_NODEMAVEN_KEY_NAME is chief-of-staff, the real app's own");
  refused("no sub-user prefix", defining("COS_NODEMAVEN_SUBUSER_PREFIX", '""'), "gives no COS_NODEMAVEN_SUBUSER_PREFIX");
  refused("the real app's sub-user prefix", defining("COS_NODEMAVEN_SUBUSER_PREFIX", '"cos_"'), "COS_NODEMAVEN_SUBUSER_PREFIX is cos_, the real app's own");
  refused("a binding only the sandbox has", run(base, { ...created, kv_namespaces: [{ binding: "KV", id: "x" }] }), 'sets "kv_namespaces", which wrangler.jsonc does not have');
  // The sandbox file restates nothing it takes as it is: its own
  // `durable_objects` could bind the real app's objects.
  const realObjects = { bindings: base.durable_objects.bindings.map((b) => (b.class_name === "Run" ? b : { ...b, script_name: base.name })) };
  refused("the real app's Durable Objects", run(base, { ...created, durable_objects: realObjects }), 'sets "durable_objects", which the sandbox takes from wrangler.jsonc as it is');
  for (const [key, value] of Object.entries({ workers_dev: true, vars: { APP_ORIGIN: "https://example.com" }, triggers: { crons: [] }, main: "src/other.ts" })) {
    refused(`the sandbox's own ${key}`, run(base, { ...created, [key]: value }), `sets "${key}", which the sandbox takes from wrangler.jsonc as it is`);
  }
  refused("other classes", run(base, { ...created, exports: { Chief: base.exports.Chief } }), '"exports" declare other classes');

  // A branch is deployed to the sandbox before anyone has reviewed it, so
  // its route may match nothing outside the sandbox's own path, and its
  // classes may start no container but the sandbox's own.
  const address = "akshayprabhakant.com/sandbox/chief-of-staff";
  const routed = (routes) => run(base, { ...created, routes });
  const zoned = (pattern) => [{ pattern, zone_name: "akshayprabhakant.com" }];
  for (const pattern of [address, `${address}/*`]) {
    const result = routed(zoned(pattern));
    if (result.status !== 0) fail(`the sandbox's own route ${pattern} was refused: ${result.stderr}`);
    expect(`the route ${pattern}`, JSON.parse(readFileSync(out, "utf8")).routes.map((r) => r.pattern), [pattern]);
  }
  const elsewhere = [
    "akshayprabhakant.com/chief-of-staff/*",
    "akshayprabhakant.com/*",
    "akshayprabhakant.com/sandbox/*",
    "akshayprabhakant.com/sandbox/chief*",
    `${address}-2*`,
    `*${address}*`,
    `*.${address}*`,
    "example.com/sandbox/chief-of-staff*",
  ];
  for (const pattern of elsewhere) refused(`the route ${pattern}`, routed(zoned(pattern)), `"routes" has ${pattern}, which is not the sandbox's own address`);
  refused("a route outside the sandbox beside its own", routed([...created.routes, ...zoned("akshayprabhakant.com/*")]), '"routes" has akshayprabhakant.com/*, which is not the sandbox\'s own address');
  refused("a route written as a string", routed(["akshayprabhakant.com/*"]), '"routes" has akshayprabhakant.com/*, which is not the sandbox\'s own address');
  refused("a route with no pattern", routed([{ zone_name: "akshayprabhakant.com" }]), '"routes" has a route with no pattern');
  const starting = (cls, container) => ({ ...created.exports, [cls]: { ...created.exports[cls], container } });
  refused("Run starting the real app's container", run(base, { ...created, exports: starting("Run", base.exports.Run.container) }), '"exports" has Run start the container agent');
  refused("another class starting the real app's container", run(base, { ...created, exports: starting("Chief", base.exports.Run.container) }), '"exports" has Chief start the container agent');
  refused(
    "a container application that is not the sandbox's",
    run(base, { ...created, containers: created.containers.map((c) => ({ ...c, name: "other-agent" })), exports: starting("Run", "other-agent") }),
    '"containers" names other-agent, not the sandbox\'s own sandbox-agent',
  );
  console.log("check-sandbox-config: ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
