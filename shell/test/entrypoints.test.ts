// Every export of the Worker's main module is an entrypoint to the runtime
// (`ctx.exports`): the default handler, the Durable Object classes and the
// five names' entrypoints. workerd refuses to start a Worker that exports a
// plain value there (src/crons.ts), so none is.
import { describe, expect, it } from "vitest";
import * as main from "../src/index";

describe("the Worker's main module", () => {
  it("exports only its handler and its classes", () => {
    const { default: handler, ...named } = main;
    expect(typeof handler.fetch).toBe("function");
    for (const [name, value] of Object.entries(named)) expect(typeof value, `${name} is not an entrypoint`).toBe("function");
    expect(Object.keys(named).sort()).toEqual(["Chief", "FilesCos", "HubCos", "ModelsCos", "Owner", "Run", "SessionsCos", "VaultCos"]);
  });
});
