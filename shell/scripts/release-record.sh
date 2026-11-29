#!/usr/bin/env bash
# The release pipelines' "Record the release" step
# (.github/workflows/release-shell.yml and release-agent.yml): a GitHub
# release named TAG, at GITHUB_SHA, with the notes in the given file.
#
#   TAG=... GITHUB_SHA=... GITHUB_REPOSITORY=owner/repo scripts/release-record.sh release-notes.md
#
# A re-run of the same workflow run has the same run number, so the same TAG
# and the same commit: when TAG already names GITHUB_SHA the release is
# already recorded, so its notes are brought up to date (or the release is
# created on the existing tag) and the step succeeds. When TAG names a
# different commit it fails, naming both. `make release-deploy-check` runs
# this with a stand-in for gh (scripts/check-release-record.mjs).
set -euo pipefail

notes="${1:?release-record: name the release notes file}"

# The exact ref, or nothing when the tag does not exist (matching-refs
# answers [] rather than 404, so any error here is a real one).
ref="$(gh api "repos/${GITHUB_REPOSITORY}/git/matching-refs/tags/${TAG}" \
  --jq ".[] | select(.ref == \"refs/tags/${TAG}\") | \"\(.object.type) \(.object.sha)\"")"

if [ -z "$ref" ]; then
  exec gh release create "$TAG" --target "$GITHUB_SHA" --title "$TAG" --notes-file "$notes"
fi

read -r type sha <<<"$ref"
if [ "$type" = "tag" ]; then
  sha="$(gh api "repos/${GITHUB_REPOSITORY}/git/tags/${sha}" --jq .object.sha)"
fi

if [ "$sha" != "$GITHUB_SHA" ]; then
  echo "::error::release-record: tag ${TAG} already exists on ${sha}, not on this run's commit ${GITHUB_SHA}; it is not this run's release, so nothing was recorded" >&2
  exit 1
fi

echo "release-record: tag ${TAG} already names ${GITHUB_SHA} (a re-run); recording the release on it"
if gh release view "$TAG" --json tagName >/dev/null 2>&1; then
  exec gh release edit "$TAG" --title "$TAG" --notes-file "$notes"
fi
exec gh release create "$TAG" --verify-tag --title "$TAG" --notes-file "$notes"
