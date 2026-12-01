// What the release pipelines build from the kept agent image tags: every
// Worker release's image map, and the refusal of a Worker that would not
// speak a kept image's seam; and what a live check's answer means for the
// release that asked for it.
import { describe, expect, it } from "vitest";
import { isImageTag, isRunUrl, previousRelease, readLiveCheck, releaseConfig, seamsRefused, tagsToRetire, type CheckRow, type ImagePointer, type KeptImage } from "../src/release/agent-images";
import { ACCEPTED_SEAMS } from "../src/agent/seam";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const kept: KeptImage[] = [
  { tag: "agent-v0.1.0-1", digest: `sha256:${"a".repeat(64)}`, seam: 1 },
  { tag: "agent-v0.1.0-2", digest: `sha256:${"b".repeat(64)}`, seam: 1 },
];
const raw = {
  name: "chief-of-staff-shell",
  containers: [{ name: "agent", scheduling_policy: "durable_object" }],
  exports: { Run: { type: "durable-object", storage: "sqlite", container: "agent" } },
  vars: { APP_ORIGIN: "https://example.com" },
};

describe("a release's image map", () => {
  it("holds every kept tag, each pinned by digest in the account's registry", () => {
    const config = releaseConfig(raw, kept, ACCOUNT);
    expect(config.containers).toEqual([
      {
        name: "agent",
        scheduling_policy: "durable_object",
        images: {
          "agent-v0.1.0-1": { image: `registry.cloudflare.com/${ACCOUNT}/chief-of-staff-agent@sha256:${"a".repeat(64)}` },
          "agent-v0.1.0-2": { image: `registry.cloudflare.com/${ACCOUNT}/chief-of-staff-agent@sha256:${"b".repeat(64)}` },
        },
      },
    ]);
    expect(config.vars).toEqual(raw.vars);
  });

  it("has no map before any tag is kept, and leaves a config with no agent container as it is", () => {
    expect(releaseConfig({ ...raw, containers: [{ name: "agent", images: { old: {} } }] }, [], ACCOUNT).containers).toEqual([{ name: "agent" }]);
    const none = { name: "x" };
    expect(releaseConfig(none, kept, ACCOUNT)).toBe(none);
  });

  it("maps the container Run starts, from its own registry repository", () => {
    const sandbox = {
      ...raw,
      containers: [{ name: "sandbox-agent", scheduling_policy: "durable_object" }],
      exports: { Run: { type: "durable-object", storage: "sqlite", container: "sandbox-agent" } },
    };
    expect(releaseConfig(sandbox, kept, ACCOUNT).containers?.[0]?.images).toEqual({
      "agent-v0.1.0-1": { image: `registry.cloudflare.com/${ACCOUNT}/chief-of-staff-sandbox-agent@sha256:${"a".repeat(64)}` },
      "agent-v0.1.0-2": { image: `registry.cloudflare.com/${ACCOUNT}/chief-of-staff-sandbox-agent@sha256:${"b".repeat(64)}` },
    });
  });

  it("refuses a row that is not an image, or no account id", () => {
    expect(() => releaseConfig(raw, [{ ...kept[0]!, digest: "latest" }], ACCOUNT)).toThrow(/no image/);
    expect(() => releaseConfig(raw, [{ ...kept[0]!, tag: "x'; DROP TABLE users; --" }], ACCOUNT)).toThrow(/no image/);
    expect(() => releaseConfig(raw, kept, "")).toThrow(/account id/);
  });
});

describe("every Worker release still speaks every kept image", () => {
  it("names the kept tags whose seam it does not speak", () => {
    expect(seamsRefused(kept, ACCEPTED_SEAMS)).toEqual([]);
    expect(seamsRefused([...kept, { tag: "agent-v0.2.0-3", digest: `sha256:${"c".repeat(64)}`, seam: 2 }], ACCEPTED_SEAMS).map((k) => k.tag)).toEqual(["agent-v0.2.0-3"]);
  });
});

describe("a rollback's target", () => {
  // agent_image_releases, newest first, after each pointer is added.
  const after = (...pointers: Array<[string, ImagePointer["kind"]]>) => pointers.map(([tag, kind]) => ({ tag, kind })).reverse();

  it("is the release before the current tag, and a second rollback steps further back, never forward", () => {
    expect(previousRelease(after(["A", "release"], ["B", "release"]))).toBe("A");
    expect(previousRelease(after(["A", "release"], ["B", "release"], ["A", "rollback"]))).toBeNull();
    expect(previousRelease(after(["Z", "release"], ["A", "release"], ["B", "release"], ["A", "rollback"]))).toBe("Z");
    expect(previousRelease(after(["Z", "release"], ["A", "release"], ["B", "release"], ["A", "rollback"], ["Z", "rollback"]))).toBeNull();
  });

  it("is none before a second release, and the release before a new one released after a rollback", () => {
    expect(previousRelease([])).toBeNull();
    expect(previousRelease(after(["A", "release"]))).toBeNull();
    expect(previousRelease(after(["A", "release"], ["A", "release"]))).toBeNull();
    expect(previousRelease(after(["A", "release"], ["B", "release"], ["A", "rollback"], ["C", "release"]))).toBe("B");
  });
});

describe("the tags a release retires", () => {
  const image = (tag: string): KeptImage => ({ tag, digest: `sha256:${"a".repeat(64)}`, seam: 1 });
  const pointers = (...p: Array<[string, ImagePointer["kind"]]>) => p.map(([tag, kind]) => ({ tag, kind })).reverse();

  it("are every kept tag but the current one, the previous one, and any an unfinished run uses", () => {
    const kept = ["A", "B", "C", "D", "E"].map(image);
    const released = pointers(["A", "release"], ["B", "release"], ["C", "release"], ["D", "release"]);
    expect(tagsToRetire(kept, released, new Set())).toEqual(["A", "B", "E"]);
    // A run parked on A resumes on A: A stays.
    expect(tagsToRetire(kept, released, new Set(["A"]))).toEqual(["B", "E"]);
  });

  it("keep a rollback's target, and the tag rolled back from while a run uses it", () => {
    const kept = ["A", "B", "C"].map(image);
    const rolledBack = pointers(["A", "release"], ["B", "release"], ["C", "release"], ["B", "rollback"]);
    expect(tagsToRetire(kept, rolledBack, new Set(["C"]))).toEqual([]);
    expect(tagsToRetire(kept, rolledBack, new Set())).toEqual(["C"]);
  });

  it("are none before the first release, when a kept tag is the one being released", () => {
    expect(tagsToRetire([image("A")], [], new Set())).toEqual([]);
    expect(tagsToRetire([], [], new Set())).toEqual([]);
  });
});

describe("what the pipelines write into SQL", () => {
  it("is only an exact tag or run URL", () => {
    expect(isImageTag("agent-v0.1.0-12")).toBe(true);
    expect(isImageTag("agent-v0.1.0-12' OR 1=1")).toBe(false);
    expect(isImageTag("latest")).toBe(false);
    expect(isRunUrl("https://github.com/owner/chief-of-staff/actions/runs/123")).toBe(true);
    expect(isRunUrl("https://github.com/owner/chief-of-staff/actions/runs/123/attempts/2")).toBe(true);
    expect(isRunUrl("https://example.com/'); DELETE FROM agent_images; --")).toBe(false);
  });
});

describe("what a live check's answer means for the release", () => {
  const five = (status: object) => Object.fromEntries(["sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos"].map((n) => [n, status]));
  const offline = { "example.com": { error: "ConnectTimeout: " } };
  const answer = (worker_tag: string | null, ok: boolean, result: object): CheckRow => ({ done_at: "2026-12-01T15:01:41Z", ok: ok ? 1 : 0, worker_tag, result: JSON.stringify(result) });
  const passed = (tag: string) => answer(tag, true, { ok: true, names: five({ status: 200 }), internet: offline });

  it("waits while the check is unanswered", () => {
    expect(readLiveCheck(undefined, "shell-v0.1.0-66")).toEqual({ next: "wait" });
    expect(readLiveCheck({ done_at: null, ok: null, worker_tag: null, result: null }, "shell-v0.1.0-66")).toEqual({ next: "wait" });
  });

  it("passes on the release's own Worker version, the outside host timing out as it must with the internet off", () => {
    expect(readLiveCheck(passed("shell-v0.1.0-66"), "shell-v0.1.0-66")).toEqual({ next: "pass" });
    expect(readLiveCheck(passed("shell-v0.1.0-65"))).toEqual({ next: "pass" });
  });

  it("asks again when another Worker version answered, whatever it found", () => {
    const why = "Worker version shell-v0.1.0-65 was still answering, not shell-v0.1.0-66, the release just deployed";
    expect(readLiveCheck(passed("shell-v0.1.0-65"), "shell-v0.1.0-66")).toEqual({ next: "ask-again", why });
    expect(readLiveCheck(answer("shell-v0.1.0-65", false, { error: "Error: no container" }), "shell-v0.1.0-66")).toEqual({ next: "ask-again", why });
    expect(readLiveCheck(answer(null, true, {}), "shell-v0.1.0-66").next).toBe("ask-again");
  });

  it("asks again when a ConnectTimeout failed it", () => {
    const why = "it failed on a ConnectTimeout on Worker version shell-v0.1.0-66";
    expect(readLiveCheck(answer("shell-v0.1.0-66", false, { error: "ConnectTimeout: " }), "shell-v0.1.0-66")).toEqual({ next: "ask-again", why });
    const nameTimedOut = { ok: false, names: { ...five({ status: 200 }), "hub.cos": { error: "ConnectTimeout: " } }, internet: offline };
    expect(readLiveCheck(answer("shell-v0.1.0-66", false, nameTimedOut), "shell-v0.1.0-66")).toEqual({ next: "ask-again", why });
  });

  it("fails at once on any other failure", () => {
    const why = "it failed on Worker version shell-v0.1.0-66";
    const failures = [
      { error: "Error: agent-v0.1.0-9 is not in this Worker version's image map" },
      { ok: false, names: { ...five({ status: 200 }), "vault.cos": { status: 500 } }, internet: offline },
      // A timeout beside a real failure is still a real failure.
      { ok: false, names: { ...five({ status: 200 }), "hub.cos": { error: "ConnectTimeout: " }, "vault.cos": { status: 500 } }, internet: offline },
      // Something outside the five names answered.
      { ok: false, names: { ...five({ status: 200 }), "hub.cos": { error: "ConnectTimeout: " } }, internet: { "example.com": { status: 200 } } },
      // Every name answered, so the image was not the tag it was started as.
      { ok: false, names: five({ status: 200 }), internet: offline },
    ];
    for (const result of failures) expect(readLiveCheck(answer("shell-v0.1.0-66", false, result), "shell-v0.1.0-66")).toEqual({ next: "fail", why });
  });
});
