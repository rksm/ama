import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Target } from "../herdr/client.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { MachineClient } from "./machine.ts";
import { startRoute } from "./start.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };
const server = { timeout() {} };
const folder = tmpdir();

/** A store with workspace w1, and a machine client that writes down each command and fails where `fail` says. */
function setup(fail: (args: string[]) => string | null = () => null) {
  const store = new Store(7, [local]);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      agentModels: {
        ...DEFAULT_CONFIG.agentModels,
        claude: { model: "claude-haiku-5-5", effort: "low" },
      },
      profiles: {
        ...DEFAULT_CONFIG.profiles,
        work: {
          harness: "claude",
          command: "claude-work",
          args: ["--x"],
          env: { CLAUDE_CONFIG_DIR: "/w" },
          permissionMode: "default",
        },
      },
    },
    null,
  );
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "one", number: 1 }],
    tabs: [],
    agents: [],
  });
  const runs: { args: string[]; stdin: unknown }[] = [];
  const machine: MachineClient = {
    async call() {
      return { ok: true };
    },
    async run(args, stdin) {
      runs.push({
        args,
        stdin: typeof stdin === "string" && stdin ? JSON.parse(stdin) : stdin,
      });
      const error = fail(args);
      if (error) throw new Error(error);
      return args[1] === "log" ? "starting\nthe harness ended\n" : "{}";
    },
    stop() {},
  };
  let saves = 0;
  const route = (body: unknown, workspace?: string) =>
    startRoute(
      new Request("http://127.0.0.1/", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      server,
      { machine: "box", ...(workspace && { workspace }) },
      store,
      [local],
      new Map([["local", machine]]),
      () => {
        saves += 1;
      },
    );
  return { store, runs, route, saves: () => saves };
}

test("a start in a new workspace creates it after the selected one, and starts the whole profile", async () => {
  const { store, runs, route, saves } = setup();
  const res = await route({
    profile: "work",
    id: "a1",
    workspaceId: "w2",
    folder,
    after: "w1",
    workspaceLabel: "two",
    tabLabel: " my agent ",
    labels: ["urgent"],
  });
  expect(res?.status).toBe(200);
  expect(await res?.json()).toEqual({ workspace: "w2", pane: "a1" });
  expect(runs).toEqual([
    {
      args: ["workspace", "create", "--json"],
      stdin: { id: "w2", name: "two", folder, after: "w1" },
    },
    {
      args: ["agent", "start", "--json"],
      stdin: {
        id: "a1",
        profile: {
          harness: "claude",
          name: "work",
          command: "claude-work",
          args: ["--x"],
          env: { CLAUDE_CONFIG_DIR: "/w" },
        },
        folder,
        workspace: "w2",
        name: "my agent",
        model: "claude-haiku-5-5",
        effort: "low",
        "permission-mode": "default",
      },
    },
  ]);
  // The new workspace keeps its labels in the dashboard.
  expect(store.saved().labels).toEqual({ "local workspace w2": ["urgent"] });
  expect(saves()).toBe(1);
});

test("a start in a workspace names no new one, and a workspace that went leaves the new one last", async () => {
  const inWorkspace = setup();
  const res = await inWorkspace.route(
    { profile: "pi", id: "a2", folder },
    "w1",
  );
  expect(res?.status).toBe(200);
  expect(inWorkspace.runs.map((r) => r.args[1])).toEqual(["start"]);
  expect(inWorkspace.runs[0]?.stdin).toMatchObject({
    workspace: "w1",
    profile: { harness: "pi" },
  });
  expect(inWorkspace.runs[0]?.stdin).not.toHaveProperty("permission-mode");

  const gone = setup();
  await gone.route({
    profile: "claude",
    id: "a3",
    workspaceId: "w3",
    folder,
    after: "gone",
  });
  expect(gone.runs[0]?.stdin).not.toHaveProperty("after");
});

test("a start that fails says why, with the end of the runner's log", async () => {
  const { runs, route } = setup((args) =>
    args[1] === "start" ? "the agent a1 closed: no such program" : null,
  );
  const res = await route({ profile: "claude", id: "a1", folder }, "w1");
  expect(res?.status).toBe(502);
  expect(await res?.json()).toEqual({
    error:
      "the agent a1 closed: no such program\n\nThe end of the runner's log:\nstarting\nthe harness ended\n",
  });
  expect(runs.at(-1)?.args).toEqual(["agent", "log", "a1"]);
});

test("a start checks its profile, its IDs, and its folder", async () => {
  const { runs, route } = setup();
  expect(
    (await route({ profile: "nope", id: "a1", folder }, "w1"))?.status,
  ).toBe(400);
  expect(
    (await route({ profile: "pi", id: "A b", folder }, "w1"))?.status,
  ).toBe(400);
  expect((await route({ profile: "pi", id: "a1", folder }))?.status).toBe(400);
  expect(
    (await route({ profile: "pi", id: "a1", folder: "rel" }, "w1"))?.status,
  ).toBe(400);
  expect((await route({ profile: "pi", id: "a1", folder }, "w9"))?.status).toBe(
    404,
  );
  expect(runs).toEqual([]);
  // A machine without a client goes to the Herdr route.
  const herdr = await startRoute(
    new Request("http://127.0.0.1/", { method: "POST", body: "{}" }),
    server,
    { machine: "box" },
    new Store(7, [local]),
    [local],
    new Map(),
    () => {},
  );
  expect(herdr).toBeNull();
});

test("the pages get the profiles without the values of their environment", () => {
  const { store } = setup();
  const change = store.configChange();
  if (change.type !== "config") throw new Error("no config change");
  expect(change.config.profiles.work?.env).toEqual({ CLAUDE_CONFIG_DIR: "" });
  expect(store.getConfig().profiles.work?.env).toEqual({
    CLAUDE_CONFIG_DIR: "/w",
  });
});
