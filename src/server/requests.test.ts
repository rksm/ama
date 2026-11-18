import { expect, test } from "bun:test";
import type { Target } from "../herdr/client.ts";
import { type AgentRecord, PROTO } from "../runner/record.ts";
import type { MachineClient, RunnerAnswer } from "./machine.ts";
import { agentOf } from "./records.ts";
import { runnerRoute } from "./requests.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };

function record(fields: Partial<AgentRecord>): AgentRecord {
  return {
    proto: PROTO,
    rev: 1,
    id: "a1",
    session: "s1",
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: "/work",
    name: "agent a1",
    workspace: { id: "w1", name: "one", folder: "/work" },
    parent: null,
    createdAt: 1000,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
    activity: "idle",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 1,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: null,
    ...fields,
  };
}

/** A store with the agent, and a machine client that answers each call with `answer`. */
function setup(
  fields: Partial<AgentRecord>,
  answer: RunnerAnswer = { ok: true },
) {
  const store = new Store(7, [local]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "one", number: 1 }],
    tabs: [{ tab_id: "a1", label: "agent a1" }],
    agents: [agentOf(record(fields))],
  });
  const calls: { id: string; request: Record<string, unknown> }[] = [];
  const machine: MachineClient = {
    async call(id, request) {
      calls.push({ id, request });
      return answer;
    },
    run: async () => "",
    stop() {},
  };
  const route = (action: string, body: unknown = {}) =>
    runnerRoute(
      new Request("http://127.0.0.1/", {
        method: "POST",
        headers: {
          host: "127.0.0.1",
          origin: "http://127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      { machine: "box", pane: "a1", action },
      store,
      [local],
      new Map([["local", machine]]),
    );
  return { calls, route };
}

test("read sends the page's turn count with an ID and its time", async () => {
  const { calls, route } = setup({ turns: 3, readTurns: 1 });
  const res = await route("read", { turns: 2 });
  expect(res?.status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.id).toBe("a1");
  expect(calls[0]?.request).toMatchObject({ type: "read", turns: 2 });
  expect(calls[0]?.request.id).toBeString();
  expect(calls[0]?.request.at).toBeNumber();
  // Without the count, the page could mark a turn that it never showed.
  expect((await route("read"))?.status).toBe(400);
  expect(calls).toHaveLength(1);
});

test("unread sends unread for an idle agent only", async () => {
  const idle = setup({ turns: 2, readTurns: 2 });
  expect((await idle.route("unread"))?.status).toBe(200);
  expect(idle.calls[0]?.request).toMatchObject({ type: "unread" });

  // An unread agent is unread already.
  const unread = setup({ turns: 2, readTurns: 1 });
  expect((await unread.route("unread"))?.status).toBe(200);
  expect(unread.calls).toEqual([]);

  const working = setup({ activity: "working" });
  expect((await working.route("unread"))?.status).toBe(409);
  expect(working.calls).toEqual([]);
});

test("a runner's refusal answers 409, and a bad request 400", async () => {
  const gone = setup({}, { ok: false, error: "not_open", message: "gone" });
  const res = await gone.route("read", { turns: 0 });
  expect(res?.status).toBe(409);
  expect(await res?.json()).toEqual({ error: "gone" });
  const bad = setup({}, { ok: false, error: "bad_request", message: "no" });
  expect((await bad.route("read", { turns: 0 }))?.status).toBe(400);
});

test("other actions, and agents of Herdr, go to the Herdr routes", async () => {
  const { route } = setup({});
  expect(await route("focus")).toBeNull();
  const store = new Store(7, [local]);
  store.applySnapshot("local", {
    workspaces: [],
    tabs: [],
    agents: [
      {
        pane_id: "a1",
        workspace_id: "w1",
        tab_id: "t1",
        agent_status: "done",
        state_change_seq: 1,
      },
    ],
  });
  const herdr = await runnerRoute(
    new Request("http://127.0.0.1/", { method: "POST" }),
    { machine: "box", pane: "a1", action: "read" },
    store,
    [local],
    new Map(),
  );
  expect(herdr).toBeNull();
});
