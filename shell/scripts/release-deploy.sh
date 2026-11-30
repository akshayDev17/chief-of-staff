#!/usr/bin/env bash
# The release pipeline's deploy of the Worker as a tagged version
# (.github/workflows/release-shell.yml, README "Releasing the shell").
#
#   TAG=... GITHUB_SHA=... ACCESS_TEAM_DOMAIN=... ACCESS_AUD=... CLOUDFLARE_ACCOUNT_ID=... scripts/release-deploy.sh
#
# It deploys wrangler.release.json: wrangler.jsonc with every kept agent
# image tag in the agent container's image map, which the step before writes
# (`node scripts/agent-images.mjs release-config wrangler.release.json`), so
# every Worker release still starts the previous image (design-v3 2.4). It
# refuses to deploy without that file.
#
# A deploy replaces every Worker variable with the ones it is given, so each
# value the Worker reads comes from the GitHub environment `production`:
# ACCESS_TEAM_DOMAIN and ACCESS_AUD (the release stops earlier without them),
# and CLOUDFLARE_ACCOUNT_ID, the account the deploy targets, as CF_ACCOUNT_ID:
# the account whose Containers usage Admin · Users reads
# (src/meter/cloudflare-usage.ts). Nothing is defaulted here. APP_ORIGIN
# ships in wrangler.jsonc "vars"; the secrets (VAULT_KEY,
# CF_ANALYTICS_TOKEN) stay. The variables the removed Bedrock,
# Foundry and Vertex AI plug-ins read are no longer passed, so a release
# clears them from the Worker. `make release-deploy-check` runs this with a
# stand-in for npx.
#
# The sandbox pipeline (.github/workflows/sandbox.yml) runs it too, on the
# sandbox's release config, from its own GitHub environment `sandbox`. On the
# sandbox's first deploy it also sets SECRETS_FILE, a file holding the
# sandbox's own new VAULT_KEY, which goes up with that version
# (`--secrets-file`, added to the Worker's secrets, never removing one).
set -euo pipefail

if [ ! -f wrangler.release.json ]; then
  echo "release-deploy: no wrangler.release.json; write it with scripts/agent-images.mjs release-config first" >&2
  exit 1
fi
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "release-deploy: CLOUDFLARE_ACCOUNT_ID is not set; set it in the GitHub environment" >&2
  exit 1
fi

secrets=()
if [ -n "${SECRETS_FILE:-}" ]; then secrets=(--secrets-file "$SECRETS_FILE"); fi

# Whose each container application on the account is
# (scripts/container-applications.mjs), read by the pipeline. Empty on the
# sandbox's deploy, when the release could not read it, and when none of
# this app's is created yet: the Worker then says it cannot tell its own
# containers from the rest.
applications=()
if [ -n "${CONTAINER_APPLICATIONS:-}" ]; then applications=(--var "CONTAINER_APPLICATIONS:${CONTAINER_APPLICATIONS}"); fi

exec npx wrangler deploy --config wrangler.release.json --tag "$TAG" --message "$TAG from ${GITHUB_SHA}" \
  --var "ACCESS_TEAM_DOMAIN:${ACCESS_TEAM_DOMAIN}" --var "ACCESS_AUD:${ACCESS_AUD}" --var "CF_ACCOUNT_ID:${CLOUDFLARE_ACCOUNT_ID}" \
  ${applications[@]+"${applications[@]}"} ${secrets[@]+"${secrets[@]}"}
