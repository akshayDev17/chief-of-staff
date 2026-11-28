// sessions.cos hands the container's session requests to the run's own `Run`
// object, which keeps and serves its ADK session (src/objects/sessions.ts);
// a run with no user (an image check) gets its ping and nothing else.
import { describe, expect, it } from "vitest";
import { answerNotYet, answerSessions, type RunSessions } from "../src/agent/cos";
import type { CosProps } from "../src/agent/names";

const props: CosProps = { run: "run-0001", object: "obj-1", user: "user-0001" };

// The run's object, recording what reached it.
function runObject(): RunSessions & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    async sessions(request: Request) {
      seen.push(`${request.method} ${new URL(request.url).pathname}`);
      return Response.json({ answered: "by the run's object" });
    },
  };
}

describe("sessions.cos", () => {
  it("hands every session request to the run's own object", async () => {
    const run = runObject();
    const request = new Request("http://sessions.cos/apps/chief_of_staff/users/user-0001/sessions", { method: "POST", body: JSON.stringify({ sessionId: "run-0001" }) });
    expect(await (await answerSessions(request, props, run)).json()).toEqual({ answered: "by the run's object" });
    expect(run.seen).toEqual(["POST /apps/chief_of_staff/users/user-0001/sessions"]);
  });

  it("answers its ping itself", async () => {
    const run = runObject();
    expect(await (await answerSessions(new Request("http://sessions.cos/v1/ping"), props, run)).json()).toEqual({ name: "sessions.cos", run: "run-0001" });
    expect(run.seen).toEqual([]);
  });

  it("gives a run with no user (an image check) its ping and nothing else", async () => {
    const check: CosProps = { run: "image-check-1", object: "obj-2" };
    const run = runObject();
    expect((await answerSessions(new Request("http://sessions.cos/apps/a/users/u/sessions"), check, run)).status).toBe(403);
    expect(run.seen).toEqual([]);
  });
});

describe("the names no run uses yet", () => {
  it("answer their ping and serve nothing", async () => {
    for (const name of ["hub.cos", "vault.cos", "files.cos"] as const) {
      expect(await answerNotYet(name, new Request(`http://${name}/v1/ping`), props).json()).toEqual({ name, run: "run-0001" });
      expect(answerNotYet(name, new Request(`http://${name}/v1/anything`), props).status).toBe(501);
    }
  });
});
