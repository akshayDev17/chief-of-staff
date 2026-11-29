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
  encodeCheckRequest,
  encodeRunRequest,
  SeamMismatch,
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

const CONTRACT: Record<SeamVersion, Record<string, unknown>> = {
  1: { info: v1Info, start: v1Start, resume: v1Resume, finished: v1Finished, waiting: v1Waiting, failed: v1Failed, checkRequest: v1CheckRequest, checkReply: v1CheckReply },
};

describe.each(ACCEPTED_SEAMS.map((seam) => [seam]))("seam %i", (seam) => {
  const example = CONTRACT[seam];

  it("has its contract examples", () => {
    expect(example).toBeDefined();
  });

  it("reads the image's info", () => {
    expect(decodeInfo(example.info)).toEqual({ seam, image: "agent-v0.1.0-1", prompts: "prompts-v1", adk: "2.15.0" });
  });

  it("sends a start and a resume in exactly the image's shape", () => {
    const start = example.start as { run: { id: string; user: string; type: string }; start: { text: string } };
    expect(encodeRunRequest(seam, start.run, { start: start.start })).toEqual(start);
    const resume = example.resume as { run: { id: string; user: string; type: string }; resume: { invocation_id: string; call_id: string; name: string; response: Record<string, unknown> } };
    const r = resume.resume;
    expect(encodeRunRequest(seam, resume.run, { resume: { invocationId: r.invocation_id, callId: r.call_id, name: r.name, response: r.response } })).toEqual(resume);
    expect(encodeCheckRequest(seam)).toEqual(example.checkRequest);
  });

  it("reads every outcome", () => {
    expect(decodeRunReply(seam, example.finished)).toEqual({ image: "agent-v0.1.0-1", prompts: "prompts-v1", outcome: "finished", text: "Used SQL daily for 4 years" });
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

describe("a body in no version this Worker speaks", () => {
  it("is a mismatch, never guessed at", () => {
    expect(() => decodeInfo({ ...v1Info, seam: 99 })).toThrow(SeamMismatch);
    expect(() => decodeInfo({ ...v1Info, image: undefined })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Finished, seam: 2 })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Finished, outcome: "parked" })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Waiting, waiting: { name: "ask_owner" } })).toThrow(SeamMismatch);
    expect(() => decodeRunReply(1, { ...v1Failed, error: { kind: "oops", message: "x" } })).toThrow(SeamMismatch);
  });
});
