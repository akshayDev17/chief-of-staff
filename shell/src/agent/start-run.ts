// A new run on the current agent image tag (design-v3 2.4, 2.6): the one way
// a run starts, so every new run takes the tag new runs are pointed at, and
// a rollback of the image (a pointer back to the previous tag) reaches every
// run started after it. A parked run never comes here: it resumes on the tag
// its record holds (`Run.step` with a resume).
//
//   startAgentRun(env, { userId, type, text }) -> { record, reply }
//
// The user's Chief names the run and records it, with the tag, in its own Run
// object (src/objects/chief.ts); that object then takes the first step in a
// container on the tag.

import type { Chief } from "../objects/chief";
import { runObjectName, type Run, type RunRecord } from "../objects/run";
import { readCurrentImage } from "./images";
import type { RunReply } from "./seam";

export interface StartRunEnv {
  DB: D1Database;
  CHIEF: DurableObjectNamespace<Chief>;
  RUN: DurableObjectNamespace<Run>;
}

export class NoImageReleased extends Error {
  constructor() {
    super("no agent image is released yet: the agent image's pipeline points new runs at a tag");
    this.name = "NoImageReleased";
  }
}

export async function startAgentRun(env: StartRunEnv, input: { userId: string; type: string; text: string }): Promise<{ record: RunRecord; reply: RunReply }> {
  const image = await readCurrentImage(env.DB);
  if (!image) throw new NoImageReleased();
  const record = await env.CHIEF.getByName(input.userId).startRun({ userId: input.userId, type: input.type, imageTag: image.tag });
  const reply = await env.RUN.getByName(runObjectName(input.userId, record.runId)).step({ start: { text: input.text } });
  return { record, reply };
}
