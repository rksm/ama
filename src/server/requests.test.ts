import { expect, test } from "bun:test";
import type { Target } from "../herdr/client.ts";
import { type AgentRecord, PROTO } from "../runner/record.ts";
import type { MachineClient, RunnerAnswer } from "./machine.ts";
import { agentOf } from "./records.ts";
import { runnerRoute } from "./requests.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };
const server = { timeout() {} };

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
  /** The files that `ama agent save` got, by their paths. */
  const saved = new Map<string, { args: string[]; bytes: unknown }>();
  const machine: MachineClient = {
    async call(id, request) {
      calls.push({ id, request });
      return answer;
    },
    async run(args, bytes) {
      const path = `/state/a1/files/${saved.size}/${args[3]}`;
      saved.set(path, { args, bytes });
      return `${path}\n`;
    },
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
      server,
      { machine: "box", pane: "a1", action },
      store,
      [local],
      new Map([["local", machine]]),
    );
  return { calls, saved, route };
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
    server,
    { machine: "box", pane: "a1", action: "read" },
    store,
    [local],
    new Map(),
  );
  expect(herdr).toBeNull();
});

test("a prompt saves its files on the machine, and sends their paths with the page's ID", async () => {
  const { calls, saved, route } = setup({});
  const png = Buffer.from("\x89PNG\r\n\x1a\n....", "latin1");
  const res = await route("prompt", {
    id: "p1",
    at: 1234,
    mode: "steer",
    text: "see [Image #1] and [File #1]",
    images: [`data:image/png;base64,${png.toString("base64")}`],
    files: [{ name: "notes.txt", url: "data:text/plain;base64,aGk=" }],
  });
  expect(res?.status).toBe(200);
  expect([...saved.values()].map((s) => s.args)).toEqual([
    ["agent", "save", "a1", "image.png"],
    ["agent", "save", "a1", "notes.txt"],
  ]);
  expect(
    Buffer.from(saved.get("/state/a1/files/0/image.png")?.bytes as Uint8Array),
  ).toEqual(png);
  expect(calls).toEqual([
    {
      id: "a1",
      request: {
        type: "prompt",
        id: "p1",
        at: 1234,
        text: "see [Image #1] and  /state/a1/files/1/notes.txt ",
        images: ["/state/a1/files/0/image.png"],
        mode: "steer",
      },
    },
  ]);
});

test("stop sends interrupt with the page's ID, and dequeue names the prompt", async () => {
  const { calls, route } = setup({ activity: "working" });
  expect((await route("stop", { id: "s1", at: 5 }))?.status).toBe(200);
  expect((await route("dequeue", { prompt: "p1" }))?.status).toBe(200);
  expect(calls.map((c) => c.request)).toMatchObject([
    { type: "interrupt", id: "s1", at: 5 },
    { type: "dequeue", prompt: "p1" },
  ]);
});

test("answer names the request by the form's call ID, with the answers or chat", async () => {
  const { calls, route } = setup({});
  const answers = [{ picks: [1], text: "" }];
  expect((await route("answer", { callId: "r1", answers }))?.status).toBe(200);
  expect((await route("answer", { callId: "r1", chat: true }))?.status).toBe(
    200,
  );
  expect(calls.map((c) => c.request)).toMatchObject([
    { type: "answer", request: "r1", answers },
    { type: "answer", request: "r1", chat: true },
  ]);
  expect(calls[1]?.request).not.toHaveProperty("answers");
});

test("an answer that comes too late says that the request is gone", async () => {
  const late = setup(
    {},
    { ok: false, error: "request_gone", message: "the request is gone" },
  );
  const res = await late.route("answer", { callId: "r1", chat: true });
  expect(res?.status).toBe(409);
  expect(await res?.json()).toEqual({
    error:
      "The request is gone: another dashboard answered it, or the agent took it back.",
  });
});
