#!/usr/bin/env node
// The sandbox pipeline's config (.github/workflows/sandbox.yml; README "The
// sandbox"): writes wrangler.jsonc with each top-level key of
// wrangler.sandbox.jsonc in its place (src/release/sandbox-config.ts), or
// refuses, naming each thing the sandbox would share with the real app or
// run differently. Run in shell/.
//
//   node scripts/sandbox-config.mjs <out>
//
// The release scripts then read <out> instead of wrangler.jsonc
// (SHELL_CONFIG=<out>). Touches no account.
import { writeFileSync } from "node:fs";
import { experimental_readRawConfig } from "wrangler";
import { sandboxConfig } from "../src/release/sandbox-config.ts";

const [out] = process.argv.slice(2);
if (!out) {
  console.error("sandbox-config: name the file to write");
  process.exit(1);
}
try {
  const base = experimental_readRawConfig({ config: "wrangler.jsonc" }).rawConfig;
  const sandbox = experimental_readRawConfig({ config: "wrangler.sandbox.jsonc" }).rawConfig;
  const config = sandboxConfig(base, sandbox);
  writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`sandbox-config: wrote ${out} for Worker ${config.name}`);
} catch (error) {
  console.error(`sandbox-config: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
