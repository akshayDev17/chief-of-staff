#!/usr/bin/env node
// `make release-deploy-check` (part of `make test`): runs the release's
// "Record the release" step, scripts/release-record.sh, for real with a
// stand-in `gh` that answers the tag lookup from a fixture and records every
// call, and checks what it does when the tag is new, when it already names
// this commit (a re-run: with and without its release, lightweight and
// annotated), and when it names another commit (it fails, naming both, and
// records nothing). No account is touched.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const script = join(dirname(fileURLToPath(import.meta.url)), "release-record.sh");
const fail = (message) => {
  console.error(`check-release-record: ${message}`);
  process.exit(1);
};

const TAG = "shell-v0.1.0-47";
const SHA = "1111111111111111111111111111111111111111";
const OTHER = "2222222222222222222222222222222222222222";
const ANNOTATION = "3333333333333333333333333333333333333333";
const REPO = "owner/repo";
const NOTES = "release-notes.md";

// The stand-in gh: `api .../matching-refs/...` prints $REF (what the real
// --jq filter yields), `api .../git/tags/...` prints $DEREF, `release view`
// succeeds only when $RELEASE=1; every call is appended to the record.
const GH = `#!/usr/bin/env bash
printf '%s\\0' "$@" >> "$RECORD"; printf '\\n' >> "$RECORD"
case "$1 $2" in
  "api repos/${REPO}/git/matching-refs/"*) [ -n "$REF" ] && printf '%s\\n' "$REF"; exit 0 ;;
  "api repos/${REPO}/git/tags/"*) printf '%s\\n' "$DEREF"; exit 0 ;;
  "release view") [ "$RELEASE" = 1 ]; exit $? ;;
  *) exit 0 ;;
esac
`;

const dir = mkdtempSync(join(tmpdir(), "cos-release-record-"));
try {
  const record = join(dir, "gh-calls");
  writeFileSync(join(dir, "gh"), GH);
  chmodSync(join(dir, "gh"), 0o755);
  const run = (fixture) => {
    rmSync(record, { force: true });
    const done = spawnSync("bash", [script, NOTES], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, RECORD: record, TAG, GITHUB_SHA: SHA, GITHUB_REPOSITORY: REPO, REF: "", DEREF: "", RELEASE: "0", ...fixture },
    });
    const calls = existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => line.split("\0").slice(0, -1)) : [];
    return { ...done, calls };
  };
  const succeeds = (name, fixture, expected) => {
    const done = run(fixture);
    if (done.status !== 0) fail(`${name}: the step failed: ${done.stderr}`);
    const writes = done.calls.filter((call) => call[0] === "release" && call[1] !== "view");
    if (!isDeepStrictEqual(writes, [expected])) fail(`${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(writes)}`);
  };

  const create = ["release", "create", TAG, "--target", SHA, "--title", TAG, "--notes-file", NOTES];
  const createOnTag = ["release", "create", TAG, "--verify-tag", "--title", TAG, "--notes-file", NOTES];
  const edit = ["release", "edit", TAG, "--title", TAG, "--notes-file", NOTES];

  succeeds("a new tag", {}, create);
  const lookup = run({}).calls[0];
  if (!isDeepStrictEqual(lookup.slice(0, 2), ["api", `repos/${REPO}/git/matching-refs/tags/${TAG}`])) fail(`it looked the tag up as ${JSON.stringify(lookup)}`);
  succeeds("a re-run whose release exists", { REF: `commit ${SHA}`, RELEASE: "1" }, edit);
  succeeds("a re-run whose tag exists without a release", { REF: `commit ${SHA}` }, createOnTag);
  succeeds("a re-run on an annotated tag", { REF: `tag ${ANNOTATION}`, DEREF: SHA, RELEASE: "1" }, edit);

  for (const [name, fixture] of [
    ["a tag on another commit", { REF: `commit ${OTHER}`, RELEASE: "1" }],
    ["an annotated tag on another commit", { REF: `tag ${ANNOTATION}`, DEREF: OTHER, RELEASE: "1" }],
  ]) {
    const done = run(fixture);
    if (done.status === 0) fail(`${name}: it succeeded`);
    if (!done.stderr.includes(OTHER) || !done.stderr.includes(SHA)) fail(`${name}: the error does not name both commits: ${done.stderr}`);
    if (done.calls.some((call) => call[0] === "release")) fail(`${name}: it touched the release: ${JSON.stringify(done.calls)}`);
  }

  const unnamed = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, RECORD: record, TAG, GITHUB_SHA: SHA, GITHUB_REPOSITORY: REPO } });
  if (unnamed.status === 0) fail("it ran without a notes file");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("check-release-record: ok");
