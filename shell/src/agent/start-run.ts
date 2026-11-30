// A new run on the current agent image tag (design-v3 2.4, 2.6): the one way
// a run starts, so every new run takes the tag new runs are pointed at, and
// a rollback of the image (a pointer back to the previous tag) reaches every
// run started after it. A parked run never comes here: it resumes on the tag
// its record holds (src/objects/run.ts).
//
//   startAgentRun(env, { userId, type, text, mail?, waitTimeoutSeconds?, browser?, site? }) -> RunRecord
//
// The user's Chief names the run and records it, with the tag and its first
// message, in its own Run object (src/objects/chief.ts); that object's alarm
// then takes the first step in a container on the tag, so the caller does
// not wait for it.

import type { MailExpect } from "../mail/match";
import type { Chief } from "../objects/chief";
import type { Run, RunRecord } from "../objects/run";
import { readCurrentImage } from "./images";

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

export interface AgentRunStart {
  userId: string;
  type: string;
  text: string;
  mail?: MailExpect;
  waitTimeoutSeconds?: number;
  // A run with Chrome (src/objects/run.ts RunStart).
  browser?: boolean;
  site?: string;
}

export async function startAgentRun(env: StartRunEnv, input: AgentRunStart): Promise<RunRecord> {
  const image = await readCurrentImage(env.DB);
  if (!image) throw new NoImageReleased();
  return env.CHIEF.getByName(input.userId).startRun({ ...input, imageTag: image.tag });
}
