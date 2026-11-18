import { expect, test } from "bun:test";
import type { Target } from "../herdr/client.ts";
import type { MachineClient } from "./machine.ts";
import { workspaceRoute } from "./workspaces.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };

/** The route with a machine that records each command and prints a workspace. */
function setup() {
  const runs: { args: string[]; stdin: unknown }[] = [];
  const machine: MachineClient = {
    call: async () => ({ ok: true }),
    async run(args, stdin) {
      runs.push({ args, stdin });
      return JSON.stringify({ id: "w1", name: "one", folder: "/w", order: 0 });
    },
    stop() {},
  };
  const machines = new Map([["local", machine]]);
  const route = (action: "rename" | "move", body: unknown, workspace = "w1") =>
    workspaceRoute(
      new Request("http://127.0.0.1/", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { machine: "box", workspace },
      action,
      [local],
      machines,
    );
  return { runs, route };
}

test("rename sends the name on stdin, and move names its place", async () => {
  const { runs, route } = setup();
  expect((await route("rename", { name: " it's -- new " })).status).toBe(200);
  expect((await route("move", { after: "w2" })).status).toBe(200);
  expect((await route("move", { after: null })).status).toBe(200);
  expect(runs).toEqual([
    {
      args: ["workspace", "rename", "w1", "--json"],
      stdin: JSON.stringify({ name: "it's -- new" }),
    },
    { args: ["workspace", "move", "w1", "--after", "w2"], stdin: "" },
    { args: ["workspace", "move", "w1", "--first"], stdin: "" },
  ]);
});

test("a bad name, place, or workspace runs no command", async () => {
  const { runs, route } = setup();
  expect((await route("rename", { name: "" })).status).toBe(400);
  expect((await route("rename", { name: "a\nb" })).status).toBe(400);
  expect((await route("move", { after: "--first" })).status).toBe(400);
  expect((await route("move", {})).status).toBe(400);
  expect((await route("move", { after: null }, "../x")).status).toBe(404);
  expect(runs).toEqual([]);
});
