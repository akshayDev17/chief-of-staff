#!/usr/bin/env node
// `make release-deploy-check` (part of `make test`): runs the release's
// deploy step, scripts/release-deploy.sh, for real with a stand-in `npx` that
// records its arguments, and checks that `wrangler deploy` gets exactly the
// release config (the one with the agent image map), the tag, the message,
// the two Access variables and the account id, and none of the removed
// provider plug-ins' variables even when the environment still holds them;
// that a secrets file (the sandbox's first deploy) is passed on, and the
// container applications' variable when the release read any; and that it
// refuses to deploy without the release config or the account id. No account
// is touched.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const script = join(dirname(fileURLToPath(import.meta.url)), "release-deploy.sh");
const fail = (message) => {
  console.error(`check-release-deploy: ${message}`);
  process.exit(1);
};

const BASE = { TAG: "shell-v0.1.0-7", GITHUB_SHA: "abc123", ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud-tag", CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef" };
// What the removed Bedrock, Foundry and Vertex AI plug-ins read; a production
// environment may still hold them.
const REMOVED = {
  AWS_APP_ROLE_ARN: "arn:aws:iam::111122223333:role/chief-of-staff-app",
  AWS_REGION: "us-east-1",
  BEDROCK_TEMPLATE_URL: "https://bucket.s3.amazonaws.com/v1.0.0.json",
  ENTRA_CLIENT_ID: "00000000-1111-2222-3333-444444444444",
  ENTRA_CERT_THUMBPRINT: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
  FOUNDRY_CREDENTIAL: "certificate",
  GOOGLE_WIF_PROVIDER: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/w",
};
const DEPLOY_ARGS = [
  "wrangler", "deploy", "--config", "wrangler.release.json", "--tag", BASE.TAG, "--message", `${BASE.TAG} from ${BASE.GITHUB_SHA}`,
  "--var", `ACCESS_TEAM_DOMAIN:${BASE.ACCESS_TEAM_DOMAIN}`, "--var", `ACCESS_AUD:${BASE.ACCESS_AUD}`,
  "--var", `CF_ACCOUNT_ID:${BASE.CLOUDFLARE_ACCOUNT_ID}`,
];

const dir = mkdtempSync(join(tmpdir(), "cos-release-deploy-"));
try {
  const record = join(dir, "npx-args");
  writeFileSync(join(dir, "npx"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${record}"\n`);
  chmodSync(join(dir, "npx"), 0o755);
  const run = (env) => {
    rmSync(record, { force: true });
    return spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, ...BASE, ...env } });
  };
  const deploy = (env) => {
    const done = run(env);
    if (done.status !== 0) fail(`the deploy step failed: ${done.stderr}`);
    if (done.stderr) fail(`the deploy step printed an error: ${done.stderr}`);
    return readFileSync(record, "utf8").split("\0").slice(0, -1);
  };

  const refused = run({});
  if (refused.status === 0 || !refused.stderr.includes("no wrangler.release.json")) fail("it deployed without the release config");
  if (existsSync(record)) fail("it called npx without the release config");

  writeFileSync(join(dir, "wrangler.release.json"), "{}\n");
  const cases = [
    ["nothing else set", {}],
    ["the removed providers' variables still set", REMOVED],
  ];
  for (const [name, env] of cases) {
    const got = deploy(env);
    if (!isDeepStrictEqual(got, DEPLOY_ARGS)) fail(`${name}: wrangler got ${JSON.stringify(got)}`);
  }
  // The sandbox's first deploy: its own vault key goes up with the version.
  const withSecrets = deploy({ SECRETS_FILE: "/tmp/vault.json" });
  if (!isDeepStrictEqual(withSecrets, [...DEPLOY_ARGS, "--secrets-file", "/tmp/vault.json"])) fail(`with a secrets file: wrangler got ${JSON.stringify(withSecrets)}`);
  // Whose each container application is, when the release read any.
  const apps = "a1b2=this,c3d4=sandbox";
  const withApps = deploy({ CONTAINER_APPLICATIONS: apps });
  if (!isDeepStrictEqual(withApps, [...DEPLOY_ARGS, "--var", `CONTAINER_APPLICATIONS:${apps}`])) fail(`with container applications: wrangler got ${JSON.stringify(withApps)}`);

  // Without the account id, unset or empty as a missing GitHub secret is, it
  // deploys nothing, rather than a Worker that cannot read Cloudflare's figures.
  const { CLOUDFLARE_ACCOUNT_ID: _, ...noAccount } = BASE;
  const noIds = [
    ["unset", noAccount],
    ["empty", { ...noAccount, CLOUDFLARE_ACCOUNT_ID: "" }],
  ];
  for (const [name, env] of noIds) {
    rmSync(record, { force: true });
    const noId = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, ...env } });
    if (noId.status === 0 || !noId.stderr.includes("CLOUDFLARE_ACCOUNT_ID is not set")) fail(`it deployed with CLOUDFLARE_ACCOUNT_ID ${name}`);
    if (existsSync(record)) fail(`it called npx with CLOUDFLARE_ACCOUNT_ID ${name}`);
  }
  console.log(`check-release-deploy: ${cases.length + 3 + noIds.length} cases passed`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
