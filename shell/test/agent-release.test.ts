// What the release pipelines build from the kept agent image tags: every
// Worker release's image map, and the refusal of a Worker that would not
// speak a kept image's seam.
import { describe, expect, it } from "vitest";
import { isImageTag, isRunUrl, previousRelease, releaseConfig, seamsRefused, tagsToRetire, type ImagePointer, type KeptImage } from "../src/release/agent-images";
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
    expect(seamsRefused([...kept, { tag: "agent-v0.2.0-3", digest: `sha256:${"c".repeat(64)}`, seam: 2 }], ACCEPTED_SEAMS)).toEqual([]);
    expect(seamsRefused([...kept, { tag: "agent-v0.3.0-1", digest: `sha256:${"c".repeat(64)}`, seam: 3 }], ACCEPTED_SEAMS).map((k) => k.tag)).toEqual(["agent-v0.3.0-1"]);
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
