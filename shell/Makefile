# shell/: the TypeScript Worker release unit. Every install comes from
# package-lock.json; `npm ci` fails when it disagrees with package.json.
# npm is pinned to the packageManager version in package.json (npm 10 cannot
# resolve this dependency tree).

NPM := npx --yes npm@11.21.3
INSTALLED := node_modules/.package-lock.json

.PHONY: test check migrations rollback-check rebuild-check roll-back-prices release-deploy-check

$(INSTALLED): package.json package-lock.json
	$(NPM) ci
	touch $@

check: $(INSTALLED)
	$(NPM) run typecheck

test: $(INSTALLED) migrations rollback-check rebuild-check release-deploy-check
	$(NPM) test

# Apply every migration, in order, to a fresh local D1 database holding only
# the made-up persona, with Cloudflare's own tool (design-v3 8.4); a failing
# file fails the build (scripts/check-migrations.mjs).
MIGRATIONS_CHECK_DB := .wrangler/migrations-check
migrations: $(INSTALLED)
	rm -rf $(MIGRATIONS_CHECK_DB)
	node scripts/check-migrations.mjs $(MIGRATIONS_CHECK_DB)

# Run the price-table rollback script against a fresh local D1 and check
# what it changed (scripts/check-price-rollback.mjs).
ROLLBACK_CHECK_DB := .wrangler/rollback-check
rollback-check: $(INSTALLED)
	rm -rf $(ROLLBACK_CHECK_DB)
	CI=1 npx wrangler d1 migrations apply chief-of-staff --local --persist-to $(ROLLBACK_CHECK_DB) < /dev/null
	node scripts/check-price-rollback.mjs $(ROLLBACK_CHECK_DB)

# Run the sandbox's clean-database rebuild against local D1 databases: a
# dropped branch's table and column are gone after it, the owner's rows come
# back under the same ids, and any config but the sandbox's is refused
# (scripts/check-sandbox-rebuild.mjs). Touches no account.
REBUILD_CHECK_DIR := .wrangler/rebuild-check
rebuild-check: $(INSTALLED)
	node scripts/check-sandbox-rebuild.mjs $(REBUILD_CHECK_DIR)

# Run the release's deploy step with a stand-in for npx and check which
# config and variables it passes to `wrangler deploy`
# (scripts/check-release-deploy.mjs), and the agent image map every release
# deploys with (scripts/check-agent-images.mjs), and the step that records
# the release with a stand-in for gh (scripts/check-release-record.mjs),
# and the sandbox's config refusing anything it would share with the real
# app (scripts/check-sandbox-config.mjs). Touches no account.
release-deploy-check: $(INSTALLED)
	node scripts/check-release-deploy.mjs
	node scripts/check-agent-images.mjs
	node scripts/check-release-record.mjs
	node scripts/check-sandbox-config.mjs

# A maintainer's rollback of the deployed price table to the snapshot before
# the newest one (prices/README.md). Needs CLOUDFLARE_API_TOKEN (T10).
roll-back-prices: $(INSTALLED)
	node scripts/roll-back-prices.mjs --remote
