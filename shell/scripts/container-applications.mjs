#!/usr/bin/env node
// The release pipelines' read of whose each container application on the
// account is (.github/workflows/release-shell.yml and sandbox.yml; README
// "The sandbox"), for the Worker variable CONTAINER_APPLICATIONS. Needs
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID; run in shell/.
//
//   node scripts/container-applications.mjs
//
// Prints `<id>=<role>` pairs, comma-separated: `this` for the container the
// deployment SHELL_CONFIG names starts (wrangler.jsonc when unset), and
// `sandbox` for the sandbox's, by the names in that config and
// wrangler.sandbox.jsonc. Any other application on the account is left out,
// so Admin · Users counts it as another app's. An application not created
// yet (the sandbox's before its first deploy) is left out too, until the
// next release reads it. It changes nothing.
//
// When SHELL_CONFIG names the sandbox's own config (its Run container is the
// sandbox's), it prints an empty line and reads nothing from the account:
// the Sandbox cost line is the real app's page's, so the sandbox's deploy
// passes no map.
import { execFileSync } from "node:child_process";
import { experimental_readRawConfig } from "wrangler";
import { agentContainer } from "../src/release/agent-images.ts";

const read = (config) => experimental_readRawConfig({ config }).rawConfig;
const fail = (message) => {
  console.error(`container-applications: ${message}`);
  process.exit(1);
};

const listed = (self, sandbox) => {
  const roleOf = (name) => (name === self ? "this" : name === sandbox ? "sandbox" : undefined);
  const apps = JSON.parse(execFileSync("npx", ["wrangler", "containers", "list", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  if (!Array.isArray(apps)) fail("wrangler did not list the applications");
  const pairs = [];
  for (const app of apps) {
    const role = roleOf(app?.name);
    if (!role) continue;
    if (typeof app.id !== "string" || !/^[A-Za-z0-9-]+$/.test(app.id)) fail(`the application ${app.name} has no id in the expected form`);
    pairs.push(`${app.id}=${role}`);
  }
  return pairs.join(",");
};

try {
  const self = agentContainer(read(process.env.SHELL_CONFIG || "wrangler.jsonc"));
  const sandbox = agentContainer(read("wrangler.sandbox.jsonc"));
  if (!self || !sandbox) fail("a config declares no container for Run");
  console.log(self === sandbox ? "" : listed(self, sandbox));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
