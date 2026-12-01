// The Worker against the seam's contract examples (testdata/seam/): for every
// seam version it accepts, it reads each reply and info an image of that
// version sends, and sends requests of exactly the shape the image takes. So
// a Worker release that stopped reading the previous image fails here.
import { describe, expect, it } from "vitest";
import {
  ACCEPTED_SEAMS,
  decodeCheckReply,
  decodeInfo,
  decodeRunReply,
  decodeRunSent,
  encodeCheckRequest,
  encodeRunRequest,
  SeamMismatch,
  stepRepliesLater,
  type SeamVersion,
} from "../src/agent/seam";
import v1Info from "../../testdata/seam/v1/info.json";
import v1Start from "../../testdata/seam/v1/run-start.request.json";
import v1Resume from "../../testdata/seam/v1/run-resume.request.json";
import v1Finished from "../../testdata/seam/v1/run-finished.reply.json";
import v1Waiting from "../../testdata/seam/v1/run-waiting.reply.json";
import v1Failed from "../../testdata/seam/v1/run-failed.reply.json";
import v1CheckRequest from "../../testdata/seam/v1/check.request.json";
import v1CheckReply from "../../testdata/seam/v1/check.reply.json";
import v2Info from "../../testdata/seam/v2/info.json";
import v2Start from "../../testdata/seam/v2/run-start.request.json";
import v2Resume from "../../testdata/seam/v2/run-resume.request.json";
import v2Accepted from "../../testdata/seam/v2/run-accepted.reply.json";
import v2Busy from "../../testdata/seam/v2/run-busy.reply.json";
import v2Finished from "../../testdata/seam/v2/run-finished.reply.json";
import v2Waiting from "../../testdata/seam/v2/run-waiting.reply.json";
import v2Failed from "../../testdata/seam/v2/run-failed.reply.json";
import v2CheckRequest from "../../testdata/seam/v2/check.request.json";
import v2CheckReply from "../../testdata/seam/v2/check.reply.json";

const CONTRACT: Record<SeamVersion, Record<string, unknown>> = {
  1: { info: v1Info, start: v1Start, resume: v1Resume, finished: v1Finished, waiting: v1Waiting, failed: v1Failed, checkRequest: v1CheckRequest, checkReply: v1CheckReply },
  2: { info: v2Info, start: v2Start, resume: v2Resume, finished: v2Finished, waiting: v2Waiting, failed: v2Failed, checkRequest: v2CheckRequest, checkReply: v2CheckReply },
};

describe.each(ACCEPTED_SEAMS.map((seam) => [seam]))("seam %i", (seam) => {
  const example = CONTRACT[seam];
  const info = example.info as { image: string; prompts: string; adk: string; chrome?: string };

  it("has its contract examples", () => {
    expect(example).toBeDefined();
  });

  it("reads the image's info, with its Chrome version from seam 2", () => {
    expect(decodeInfo(example.info)).toEqual({ seam, image: info.image, prompts: info.prompts, adk: info.adk, chrome: info.chrome ?? null });
  });

  it("sends a start and a resume in exactly the image's shape", () => {
    const start = example.start as { run: { id: string; user: string; type: string }; step?: number; start: { text: string } };
    expect(encodeRunRequest(seam, start.run, { start: start.start }, start.step ?? 1)).toEqual(start);
    const resume = example.resume as { run: { id: string; user: string; type: string }; step?: number; resume: { invocation_id: string; call_id: string; name: string; response: Record<string, unknown> } };
    const r = resume.resume;
    expect(encodeRunRequest(seam, resume.run, { resume: { invocationId: r.invocation_id, callId: r.call_id, name: r.name, response: r.response } }, resume.step ?? 2)).toEqual(resume);
    expect(encodeCheckRequest(seam)).toEqual(example.checkRequest);
  });

  it("reads every outcome", () => {
    expect(decodeRunReply(seam, example.finished)).toEqual({ image: info.image, prompts: "prompts-v1", outcome: "finished", text: "Used SQL daily for 4 years" });
    expect(decodeRunReply(seam, example.waiting)).toMatchObject({
      outcome: "waiting",
      waiting: { invocationId: "e-00000000-0000-4000-8000-000000000001", callId: "adk-00000000-0000-4000-8000-000000000002", name: "ask_owner", args: { question: "Notice period?" } },
    });
    expect(decodeRunReply(seam, example.failed)).toMatchObject({ outcome: "failed", error: { kind: "model_refused" } });
  });

  it("reads a check", () => {
    const check = decodeCheckReply(seam, example.checkReply);
    expect(check.names["models.cos"]).toEqual({ status: 200 });
    expect(check.internet["example.com"]!.status).toBeUndefined();
  });
});

describe("seam 2's /v1/run answer", () => {
  it("is accepted at once, the reply to come over sessions.cos", () => {
    expect(stepRepliesLater(2)).toBe(true);
    expect(stepRepliesLater(1)).toBe(false);
    expect(decodeRunSent(2, v2Accepted)).toEqual({ accepted: 1 });
  });

  it("or a reply that refuses the step at once", () => {
    expect(decodeRunSent(2, v2Busy)).toEqual({ reply: { image: "agent-v0.2.0-1", prompts: "prompts-v1", outcome: "failed", error: { kind: "busy", message: "this container is already running a step" } } });
  });

  it("is the step's reply itself in seam 1", () => {
    expect(decodeRunSent(1, v1Finished)).toMatchObject({ reply: { outcome: "finished" } });
    expect(() => decodeRunSent(1, { ...v2Accepted, seam: 1 })).toThrow(SeamMismatch);
  });
});

describe("a body in no version this Worker speaks", () => {
  it("is a mismatch, never guessed at", () => {
    expect(() => decodeInfo({ ...v1Info, seam: 99 })).toThrow(SeamMismatch);
    expect(() => decodeInfo({ ...v1Info, image: undefined })).toThrow(SeamMismatch);
    expect(() => decodeInfo({ ...v2Info, chrome: undefined })).toThrow(SeamMismatch);
    expect(() => decodeInfo({ ...v2Info, chrome: "" })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Finished, seam: 2 })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(2, v1Finished)).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Finished, outcome: "parked" })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Waiting, waiting: { name: "ask_owner" } })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Failed, error: { kind: "oops", message: "x" } })).toThrow(SeamMismatch);
    expect(() => decodeRunSent(2, { ...v2Accepted, step: 0 })).toThrow(SeamMismatch);
    expect(() => decodeRunSent(2, { ...v2Accepted, seam: 1 })).toThrow(SeamMismatch);
  });
});
