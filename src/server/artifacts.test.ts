import { expect, test } from "bun:test";
import { FRAME_SCRIPT } from "../shared/artifacts.ts";
import { serveArtifact } from "./artifacts.ts";
import { CommandFailed, type MachineClient, type Target } from "./machine.ts";

const target: Target = { id: "local", label: "storm", session: "s", ssh: null };
const ID = "3f2a9c1e5b7d4a60";

/** A machine whose `ama agent artifact` prints the page, or fails. */
function machineWith(page: string | null, runs: string[][] = []) {
  const machine = {
    async run(args: string[]) {
      runs.push(args);
      if (page === null)
        throw new CommandFailed("the agent a has no artifact", "");
      return page;
    },
  } as Partial<MachineClient> as MachineClient;
  return new Map([["local", machine]]);
}

const get = (path = `/api/artifacts/storm/a/${ID}`) =>
  new Request(`http://127.0.0.1:4781${path}`);

test("an artifact's page comes from its machine, sandboxed, and loads only its own data and https URLs", async () => {
  const runs: string[][] = [];
  const res = await serveArtifact(
    get(),
    { machine: "storm", agent: "a", id: ID },
    [target],
    machineWith("<p>hi</p>", runs),
  );
  expect(runs).toEqual([["agent", "artifact", "a", ID]]);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe(`<p>hi</p>${FRAME_SCRIPT}`);
  const policy = res.headers.get("content-security-policy") ?? "";
  const sandbox = policy.split("; ")[0] ?? "";
  expect(sandbox).toStartWith("sandbox allow-scripts allow-forms");
  // Never its own origin, and never the window's.
  expect(sandbox).not.toContain("allow-same-origin");
  expect(sandbox).not.toContain("allow-top-navigation");
  expect(policy).toContain("default-src data: blob: https:");
  expect(policy).toContain("form-action 'none'");
  // Plain http would reach the services on 127.0.0.1.
  expect(policy).not.toContain("http:");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
});

test("a missing artifact, machine, or bad ID answers a text that says why", async () => {
  const missing = await serveArtifact(
    get(),
    { machine: "storm", agent: "a", id: ID },
    [target],
    machineWith(null),
  );
  expect(missing.status).toBe(502);
  expect(await missing.text()).toBe("the agent a has no artifact");
  const machine = await serveArtifact(
    get(),
    { machine: "mbp", agent: "a", id: ID },
    [target],
    machineWith("x"),
  );
  expect(machine.status).toBe(404);
  const bad = await serveArtifact(
    get(),
    { machine: "storm", agent: "a", id: "../x" },
    [target],
    machineWith("x"),
  );
  expect(bad.status).toBe(400);
  const runs: string[][] = [];
  const shell = await serveArtifact(
    get(),
    { machine: "storm", agent: "a;rm -rf ~", id: ID },
    [target],
    machineWith("x", runs),
  );
  expect(shell.status).toBe(400);
  expect(runs).toEqual([]);
});
