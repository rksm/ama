import { expect, test } from "bun:test";
import { type HerdrAgent, HerdrError, type Target } from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import { sendPrompt } from "./prompt.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const remote: Target = { id: "m1", label: "agent-1", ssh: ["ssh", "agent-1"] };

function agent(pane_id: string): HerdrAgent {
  return {
    pane_id,
    workspace_id: pane_id.split(":")[0] ?? "",
    tab_id: `${pane_id.split(":")[0]}:t1`,
    agent: "claude",
    agent_status: "idle",
    state_change_seq: 1,
  };
}

/** Agent w1:p1 here, and wJ:pK on agent-1. */
function setup() {
  const store = new Store(7, [local, remote]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "herdr", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: [agent("w1:p1")],
  });
  store.applySnapshot("m1", {
    workspaces: [{ workspace_id: "wJ", label: "remote", number: 1 }],
    tabs: [{ tab_id: "wJ:t1", label: "1" }],
    agents: [agent("wJ:pK")],
  });
  const calls: unknown[][] = [];
  const client = {
    async promptAgent(target, pane, text) {
      calls.push(["prompt", target.id, pane, text]);
    },
  } as ActionClient;

  /** Posts the body to <machine>/<pane>/prompt. */
  async function send(agentPath: string, body: unknown) {
    const [machine = "", pane = ""] = agentPath.split("/");
    const req = new Request(
      `http://127.0.0.1:4780/api/agents/${agentPath}/prompt`,
      { method: "POST", body: JSON.stringify(body) },
    );
    const res = await sendPrompt(
      req,
      { machine, pane },
      store,
      [local, remote],
      client,
    );
    return { status: res.status, json: await res.json() };
  }
  return { calls, client, send };
}

test("a prompt reaches the agent, on this machine and on a saved one", async () => {
  const { calls, send } = setup();
  const text = "Fix the test.\nThen push.";
  expect((await send("local/w1:p1", { text })).status).toBe(200);
  // A machine is its ID or its label.
  expect((await send("agent-1/wJ:pK", { text: "go on" })).status).toBe(200);
  expect(calls).toEqual([
    ["prompt", "local", "w1:p1", text],
    ["prompt", "m1", "wJ:pK", "go on"],
  ]);
});

test("a bad prompt is refused", async () => {
  const { calls, send } = setup();
  for (const body of [
    { text: "" },
    { text: "   " },
    { text: 42 },
    {},
    "text",
    null,
    { text: "x".repeat(20_001) },
    { text: "ok\u001b[201~rm -rf ~\r" }, // ends the paste and sends keys
    { text: "bell\u0007" },
    { text: "c1\u009b" },
  ]) {
    expect((await send("local/w1:p1", body)).status).toBe(400);
  }
  expect(calls).toEqual([]);
});

test("a Herdr error comes back with its message", async () => {
  const { client, send } = setup();
  client.promptAgent = async () => {
    throw new HerdrError("agent_blocked", "agent w1:p1 is blocked");
  };
  expect(await send("local/w1:p1", { text: "hi" })).toEqual({
    status: 502,
    json: { error: "agent_blocked: agent w1:p1 is blocked" },
  });
});
