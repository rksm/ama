import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Conversation } from "../runner/record.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { forkRunner } from "./resume.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };

test("forkRunner starts a branch of the agent at a block, which the machine forks", async () => {
  const store = new Store([local]);
  store.setConfig(DEFAULT_CONFIG, null);
  const conv: Conversation = {
    source: "ama:antigravity",
    agent: "antigravity",
    kind: "id",
    value: "114600cd-f536-4576-9d7e-f41f20897926",
    configDir: "/home/user/.gemini/ama/src-agent",
  };
  const agent: RecordView = {
    id: "src-agent",
    workspaceId: "w1",
    harness: "antigravity",
    name: "source",
    status: "idle",
    unread: false,
    conversation: conv,
    cwd: tmpdir(),
    seq: 1,
    runner: {
      activity: "idle",
      requests: [],
      queue: [],
      rev: 1,
      turns: 1,
      readTurns: 1,
      parent: null,
      profile: "antigravity",
      notes: [],
      closed: null,
      model: "gemini-3.8-flash",
      effort: "high",
      permissionMode: null,
      asks: false,
      context: null,
      run: null,
      rewind: null,
      proto: 1,
      needsRestart: null,
      background: [],
    },
  };
  const forkedId = "fork-agent-1";
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1 }],
    agents: [agent],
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
      store.applySnapshot("local", {
        workspaces: [{ id: "w1", label: "one", number: 1 }],
        agents: [agent, { ...agent, id: forkedId, name: "source fork" }],
      });
      return "{}";
    },
    stream() {
      return { stop() {} };
    },
    stop() {},
  };

  const res = await forkRunner(
    agent,
    "source fork",
    1234,
    local,
    machine,
    store,
    forkedId,
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    workspace: "w1",
    agentId: forkedId,
    conversation: `/agents/box/${forkedId}`,
  });
  expect(runs).toHaveLength(1);
  expect(runs[0]?.args).toEqual(["agent", "start", "--json"]);
  expect(runs[0]?.stdin).toMatchObject({
    id: forkedId,
    name: "source fork",
    "branch-of": agent.id,
    at: "1234",
    model: "gemini-3.8-flash",
    effort: "high",
  });
});
