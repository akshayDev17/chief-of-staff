// What the release pipelines build from the kept agent image tags: every
// Worker release's image map, and the refusal of a Worker that would not
// speak a kept image's seam.
import { describe, expect, it } from "vitest";
import { isImageTag, isRunUrl, releaseConfig, seamsRefused, type KeptImage } from "../src/release/agent-images";
import { ACCEPTED_SEAMS } from "../src/agent/seam";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const kept: KeptImage[] = [
  { tag: "agent-v0.1.0-1", digest: `sha256:${"a".repeat(64)}`, seam: 1 },
  { tag: "agent-v0.1.0-2", digest: `sha256:${"b".repeat(64)}`, seam: 1 },
];
const raw = { name: "chief-of-staff-shell", containers: [{ name: "agent", scheduling_policy: "durable_object" }], vars: { APP_ORIGIN: "https://example.com" } };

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
