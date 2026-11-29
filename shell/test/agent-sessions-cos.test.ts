// sessions.cos hands the container's session requests to the run's own `Run`
// object, which keeps and serves its ADK session (src/objects/sessions.ts);
// a run with no user (an image check) gets its ping and nothing else.
// files.cos keeps each run's browser state, sealed under its own user's
// prefix, and refuses with a plain reason when no bucket is bound.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { answerFiles, answerNotYet, answerSessions, MAX_BROWSER_STATE_BYTES, readFileStore, type RunSessions } from "../src/agent/cos";
import type { CosProps } from "../src/agent/names";
import { userFileKey } from "../src/files";
import { userFor, VAULT_KEY } from "./test-plugin";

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

describe("files.cos", () => {
  const store = () => readFileStore({ DB: env.DB, FILES: env.FILES, VAULT_KEY });
  const save = (p: CosProps, body: BodyInit) => answerFiles(new Request("http://files.cos/v1/browser-state", { method: "PUT", body }), p, store);
  const restore = (p: CosProps) => answerFiles(new Request("http://files.cos/v1/browser-state"), p, store);

  it("saves a run's browser state sealed under its user's own prefix, and restores it whole; saved again, the newer one", async () => {
    const user = (await userFor("files-cos-owner")).id;
    const own: CosProps = { run: crypto.randomUUID(), object: "obj-1", user };
    expect((await restore(own)).status).toBe(404);
    expect(await (await save(own, "cookies=a; form=step-2")).json()).toEqual({ saved: 22 });
    const raw = await env.FILES.get(userFileKey(user, "browser-state", own.run));
    expect(new TextDecoder().decode(await raw!.arrayBuffer())).not.toContain("cookies=a");
    expect(await (await restore(own)).text()).toBe("cookies=a; form=step-2");
    await save(own, "cookies=b; form=step-3");
    expect(await (await restore(own)).text()).toBe("cookies=b; form=step-3");
  });

  it("restores only the run's own state: never another user's, nor another run's", async () => {
    const a = (await userFor("files-cos-a")).id;
    const b = (await userFor("files-cos-b")).id;
    const run = crypto.randomUUID();
    await save({ run, object: "obj-a", user: a }, "a's page");
    const theirs = await restore({ run, object: "obj-b", user: b });
    expect(theirs.status).toBe(404);
    expect(await theirs.json()).toMatchObject({ error: { type: "no_browser_state" } });
    expect((await restore({ run: crypto.randomUUID(), object: "obj-a2", user: a })).status).toBe(404);
    await save({ run, object: "obj-b", user: b }, "b's page");
    expect(await (await restore({ run, object: "obj-a", user: a })).text()).toBe("a's page");
    expect(await (await restore({ run, object: "obj-b", user: b })).text()).toBe("b's page");
  });

  it("refuses with a plain reason when no bucket is bound as FILES, or the vault key is not set", async () => {
    const own: CosProps = { run: crypto.randomUUID(), object: "obj-1", user: (await userFor("files-cos-unbound")).id };
    const unbound = await answerFiles(new Request("http://files.cos/v1/browser-state"), own, () => readFileStore({ DB: env.DB, VAULT_KEY }));
    expect(unbound.status).toBe(503);
    expect(await unbound.json()).toEqual({ error: { type: "no_file_store", code: 503, message: "no R2 bucket is bound as FILES, so files.cos keeps no files yet" } });
    const keyless = await answerFiles(new Request("http://files.cos/v1/browser-state", { method: "PUT", body: "x" }), own, () => readFileStore({ DB: env.DB, FILES: env.FILES }));
    expect(await keyless.json()).toMatchObject({ error: { message: "the vault key VAULT_KEY is not set, so files.cos cannot seal a file" } });
  });

  it("answers its ping, and refuses a run with no user, another path, and a state empty or too large", async () => {
    const own: CosProps = { run: crypto.randomUUID(), object: "obj-1", user: (await userFor("files-cos-refusals")).id };
    const never = () => Promise.reject(new Error("the store is not read"));
    expect(await (await answerFiles(new Request("http://files.cos/v1/ping"), own, never)).json()).toEqual({ name: "files.cos", run: own.run });
    expect((await answerFiles(new Request("http://files.cos/v1/browser-state"), { run: "image-check-1", object: "obj-2" }, never)).status).toBe(403);
    expect((await answerFiles(new Request("http://files.cos/v1/resume.pdf"), own, never)).status).toBe(404);
    expect((await save(own, "")).status).toBe(400);
    expect((await save(own, new Uint8Array(MAX_BROWSER_STATE_BYTES + 1))).status).toBe(400);
    expect((await answerFiles(new Request("http://files.cos/v1/browser-state", { method: "DELETE" }), own, store)).status).toBe(405);
  });
});

describe("the names no run uses yet", () => {
  it("answer their ping and serve nothing", async () => {
    for (const name of ["hub.cos", "vault.cos"] as const) {
      expect(await answerNotYet(name, new Request(`http://${name}/v1/ping`), props).json()).toEqual({ name, run: "run-0001" });
      expect(answerNotYet(name, new Request(`http://${name}/v1/anything`), props).status).toBe(501);
    }
  });
});
