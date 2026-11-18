// The fork route's handler, with a fake Herdr client.

import { expect, test } from "bun:test";
import type { ModelSetting } from "../conversation/model.ts";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { forkAgent } from "./fork.ts";
import { Store } from "./state.ts";

const machine: Target = { id: "local", label: "storm", ssh: null };

function agent(pane: string, patch: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: pane,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: "working",
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: "1a2b",
    },
    cwd: "/tmp",
    state_change_seq: 1,
    ...patch,
  };
}

test("fork starts the program's fork line in a new tab of the agent's workspace, with the agent's model and effort, waits until Herdr lists the agent, and shows it", async () => {
  const agents = [
    agent("w1:p1"),
    agent("w1:p2", {
      agent: "codex",
      agent_session: {
        source: "herdr:codex",
        agent: "codex",
        kind: "id",
        value: "019a",
      },
    }),
    agent("w1:p3", {
      agent: "pi",
      agent_session: {
        source: "herdr:pi",
        agent: "pi",
        kind: "path",
        value: "/home/r/.pi/s.jsonl",
      },
    }),
    agent("w1:p4", {
      agent: "grok",
      agent_session: {
        source: "herdr:grok",
        agent: "grok",
        kind: "id",
        value: "4444",
      },
    }),
    agent("w1:p5", { agent_session: undefined }),
    agent("w1:p6", { cwd: "/nowhere" }),
  ];
  const layout = {
    workspaces: [{ workspace_id: "w1", label: "demo", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "fix" }],
    agents,
  };
  const store = new Store(7, [machine]);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      agentCommands: { ...DEFAULT_CONFIG.agentCommands, claude: "cl" },
      // agent-models are for new agents: a fork leaves them out.
      agentModels: {
        ...DEFAULT_CONFIG.agentModels,
        claude: { model: "haiku", effort: "low" },
      },
    },
    null,
  );
  store.applySnapshot("local", layout);
  // What each agent's transcript names last. Codex's names no effort.
  const models: Record<string, ModelSetting> = {
    claude: { model: "claude-opus-5-5", effort: "high" },
    codex: { model: "gpt-6-luna", effort: null },
    pi: { model: "openrouter/some-model", effort: "low" },
  };

  const calls: unknown[][] = [];
  let panes = 10;
  const client: Partial<ActionClient> = {
    createTab: async (_, workspace, cwd, label) => {
      calls.push(["tab", workspace, cwd, label]);
      return `w1:p${++panes}`;
    },
    // Herdr lists the agent a moment after its program starts.
    typeLine: async (_, pane, line) => {
      calls.push(["type", pane, line]);
      setTimeout(() => {
        agents.push(agent(pane));
        store.applySnapshot("local", layout);
      }, 50);
    },
    revealAgent: async (_, pane) => {
      calls.push(["reveal", pane]);
    },
  };
  const fork = async (
    pane: string,
    body: unknown = {},
    method = "POST",
  ): Promise<unknown> => {
    const res = await forkAgent(
      new Request("http://127.0.0.1/", {
        method,
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      }),
      { timeout: () => {} },
      { machine: "storm", pane },
      store,
      [machine],
      client as ActionClient,
      {
        readModel: async (a) =>
          models[a.agent_session?.agent ?? ""] ?? { model: null, effort: null },
      },
    );
    const answer = (await res.json()) as { error?: string };
    return res.ok ? answer : [res.status, answer.error];
  };

  // A working agent forks too: the server types nothing into it.
  expect(await fork("w1:p1", { tabLabel: " fix fork " })).toEqual({
    workspace: "w1",
    pane: "w1:p11",
    conversation: "/agents/storm/w1%3Ap11",
  });
  await fork("w1:p2", { tabLabel: "" });
  await fork("w1:p3");
  expect(calls).toEqual([
    ["tab", "w1", "/tmp", "fix fork"],
    [
      "type",
      "w1:p11",
      "cl --resume '1a2b' --fork-session --model 'claude-opus-5-5' --effort 'high'",
    ],
    ["reveal", "w1:p11"],
    ["tab", "w1", "/tmp", null],
    ["type", "w1:p12", "codex fork '019a' -m 'gpt-6-luna'"],
    ["reveal", "w1:p12"],
    ["tab", "w1", "/tmp", null],
    // Pi restores its session's model and thinking level by itself.
    ["type", "w1:p13", "pi --fork '/home/r/.pi/s.jsonl'"],
    ["reveal", "w1:p13"],
  ]);

  expect(await fork("w1:p4")).toEqual([
    409,
    "the dashboard forks only the agents of config.yaml's agent-commands, not grok",
  ]);
  expect(await fork("w1:p5")).toEqual([
    409,
    "Herdr knows no session of this agent to fork",
  ]);
  expect(await fork("w1:p6")).toEqual([409, "storm has no folder /nowhere"]);
  expect(await fork("w1:p9")).toEqual([404, "no such agent"]);
  expect(await fork("w1:p1", { tabLabel: "a\nb" })).toEqual([
    400,
    "tabLabel must be at most 100 characters, without control characters",
  ]);
  expect(await fork("w1:p1", {}, "GET")).toEqual([405, "use POST"]);
  expect(calls).toHaveLength(9);
});
