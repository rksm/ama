import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../conversation/entries.ts";
import type { AgentRecord, Conversation } from "../runner/record.ts";
import { Cleaner, type CleanupClient } from "./cleanup.ts";
import { record } from "./fixtures/record.ts";
import { until } from "./fixtures/until.ts";
import {
  type MachineClient,
  type RunnerAnswer,
  type Target,
  Unreachable,
} from "./machine.ts";
import type { ModelChoice } from "./programs.ts";
import { agentOf } from "./records.ts";
import { runnerRoute } from "./requests.ts";
import type { Session } from "./sessions.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };
/** The requests whose time limit a route lifted (server.timeout). */
const unlimited: Request[] = [];
const server = {
  timeout(req: Request, seconds: number) {
    if (seconds === 0) unlimited.push(req);
  },
};

/** The machine as a watch shows it, with the agent of `fields`. */
const snapshot = (fields: Partial<AgentRecord>) => ({
  workspaces: [{ id: "w1", label: "one", number: 1 }],
  agents: [agentOf(record(fields))],
});

/**
 * A store with the agent, and a machine client that answers each call with
 * `answer`, or with what `answer` gives for the request's type. Each
 * cleanup check finds the cleanup done.
 */
function setup(
  fields: Partial<AgentRecord>,
  answer: RunnerAnswer | Error | Record<string, RunnerAnswer | Error> = {
    ok: true,
  },
  /** What the transcript holds at each offset. */
  lines: Map<number, Entry[]> = new Map(),
  /** The conversations that the resume list finds. */
  sessions: Session[] = [],
) {
  const store = new Store(7, [local]);
  store.applySnapshot("local", snapshot(fields));
  const calls: { id: string; request: Record<string, unknown> }[] = [];
  /** The files that `ama agent save` got, by their paths. */
  const saved = new Map<string, { args: string[]; bytes: unknown }>();
  /** The other machine commands, with their stdin. */
  const runs: { args: string[]; stdin: unknown }[] = [];
  const machine: MachineClient = {
    async call(id, request) {
      calls.push({ id, request });
      if (answer instanceof Error) throw answer;
      if (typeof answer.ok === "boolean") return answer as RunnerAnswer;
      const given = (answer as Record<string, RunnerAnswer | Error>)[
        request.type as string
      ];
      if (given instanceof Error) throw given;
      return given ?? { ok: true };
    },
    async run(args, bytes) {
      if (args[1] === "list") {
        return JSON.stringify({
          agents: [],
          workspaces: [
            { id: "w2", name: "two", folder: "/two", order: 1 },
            { id: "w1", name: "one", folder: "/work", order: 0 },
          ],
        });
      }
      if (args[1] !== "save") {
        runs.push({ args, stdin: bytes });
        // A resume and a restart print the record of the first state.
        return JSON.stringify(record({ ...fields, seq: 9 }));
      }
      const path = `/state/a1/files/${saved.size}/${args[3]}`;
      saved.set(path, { args, bytes });
      return `${path}\n`;
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const machines = new Map([["local", machine]]);
  const checks: CleanupClient = {
    readTranscript: async () => ({
      lastActivity: null,
      excerpt: "User:\n/cleanup",
      firstPrompt: null,
      context: null,
    }),
    classifyCleanup: async () => "CLEANUP_DONE",
  };
  const cleaner = new Cleaner(store, checks, machines);
  const route = (action: string, body: unknown = {}, method = "POST") =>
    runnerRoute(
      new Request("http://127.0.0.1/", {
        method,
        headers: {
          host: "127.0.0.1",
          origin: "http://127.0.0.1",
          "content-type": "application/json",
        },
        body: method === "GET" ? undefined : JSON.stringify(body),
      }),
      server,
      { machine: "box", pane: "a1", action },
      store,
      [local],
      machines,
      cleaner,
      () => {},
      { lineEntries: async (_agent, _ssh, at) => lines.get(at) ?? null },
      async () => sessions,
      async () => ({ models: MODELS, commands: [] }),
    );
  return { calls, saved, runs, route, store, cleaner, checks, machines };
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

test("side sends the question and the history, also while the agent works, and waits without a limit", async () => {
  const { calls, route } = setup(
    { activity: "working" },
    { ok: true, answer: "Teal" },
  );
  unlimited.length = 0;
  const history = [{ question: "Colour?", response: "Teal" }];
  const res = await route("side", { question: "Again?", history });
  expect(await res?.json()).toEqual({ ok: true, answer: "Teal" });
  expect(calls[0]?.request).toMatchObject({
    type: "side",
    question: "Again?",
    history,
  });
  expect(unlimited).toHaveLength(1);
  // The server checks the body, and sends nothing for a bad one.
  expect((await route("side", { question: "", history: [] }))?.status).toBe(
    400,
  );
  expect((await route("side", { question: "Why?" }))?.status).toBe(400);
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

test("an unknown action or agent answers 404, and the cleanup's wait ends with cancel-cleanup", async () => {
  const { route, calls, runs, store } = setup({});
  for (const action of ["screen", "keys", "focus", "status"]) {
    expect((await route(action))?.status).toBe(404);
  }
  const other = await runnerRoute(
    new Request("http://127.0.0.1/", { method: "POST" }),
    server,
    { machine: "box", pane: "a2", action: "read" },
    store,
    [local],
    new Map(),
    new Cleaner(store),
    () => {},
    { lineEntries: async () => null },
    async () => [],
    async () => ({ models: [], commands: [] }),
  );
  expect(other.status).toBe(404);
  expect((await route("cleanup"))?.status).toBe(200);
  expect((await route("cancel-cleanup"))?.status).toBe(200);
  expect(store.agent("local", "a1")?.cleanup).toBeNull();
  expect(calls.map((c) => c.request.type)).toEqual(["prompt"]);
  expect(runs).toEqual([]);
});

test("the Close dialog names the agent alone, and close sends close", async () => {
  const { calls, route } = setup({});
  const plan = await route("close", {}, "GET");
  expect(await plan?.json()).toEqual({
    agent: "fake",
    session: null,
    agentId: "a1",
    name: "agent a1",
    work: null,
    workspaceLabel: "one",
  });
  // The agent's ID in the path is all that counts.
  expect((await route("close", {}))?.status).toBe(200);
  expect(calls.map((c) => c.request)).toMatchObject([{ type: "close" }]);
});

test("close-and-cleanup queues /cleanup, and closes through the runner once the cleanup is done", async () => {
  const { calls, route, store } = setup({});
  expect((await route("cleanup"))?.status).toBe(200);
  expect(calls.map((c) => c.request)).toMatchObject([
    { type: "prompt", text: "/cleanup", images: [], mode: "queue" },
  ]);
  expect(store.agent("local", "a1")?.cleanup).toEqual({
    checking: false,
    error: null,
  });
  // A second cleanup of the same agent is refused.
  expect((await route("cleanup"))?.status).toBe(409);

  // The turn ends, the check finds the cleanup done, and the runner closes.
  // The view can miss a short turn's working: the turn count tells.
  store.applySnapshot(
    "local",
    snapshot({ activity: "idle", turns: 1, seq: 2 }),
  );
  await until(() => calls.length === 2, "the close");
  expect(calls.map((c) => c.request)).toMatchObject([
    { type: "prompt" },
    { type: "close" },
  ]);
  expect(store.agent("local", "a1")?.cleanup).toBeNull();
});

test("a close-and-cleanup that the page sends again under its ID sends /cleanup again, which the runner runs once", async () => {
  const { calls, route } = setup({});
  expect((await route("cleanup", { id: "c1" }))?.status).toBe(200);
  expect((await route("cleanup", { id: "c1" }))?.status).toBe(200);
  expect(calls.map((c) => c.request.id)).toEqual(["c1 prompt", "c1 prompt"]);
  // Another request is another cleanup.
  expect((await route("cleanup", { id: "c2" }))?.status).toBe(409);
});

test("a pending close-and-cleanup lasts through a restart of the server", async () => {
  const { calls, route, cleaner, checks, machines } = setup({});
  expect((await route("cleanup"))?.status).toBe(200);
  const saved = cleaner.saved();
  expect(saved).toMatchObject([
    { target: "local", pane: "a1", turns: 0, check: false },
  ]);
  // A stop of the server keeps them for the next start.
  cleaner.stop();
  expect(cleaner.saved()).toEqual(saved);

  /** The next server's store and cleaner, which wait again. */
  const restart = (cleanups: typeof saved) => {
    const store = new Store(7, [local]);
    new Cleaner(store, checks, machines).restore(cleanups, [local]);
    return store;
  };
  // The turn ended while the server was down, and its first sight shows it.
  const after = restart(saved);
  after.applySnapshot(
    "local",
    snapshot({ activity: "idle", turns: 1, seq: 2 }),
  );
  await until(() => calls.length === 2, "the close");
  expect(calls.at(-1)?.request).toMatchObject({ type: "close" });
  expect(after.agent("local", "a1")?.cleanup).toBeNull();

  // A check that the restart cut runs again at the first sight.
  const cut = restart([{ ...(saved[0] as (typeof saved)[0]), check: true }]);
  cut.applySnapshot("local", snapshot({ activity: "idle", turns: 0, seq: 2 }));
  await until(() => calls.length === 3, "the second close");
  expect(calls.at(-1)?.request).toMatchObject({ type: "close" });
});

test("a cleanup that the runner refuses leaves the agent open, and needs the summaries", async () => {
  const refused = setup({}, { ok: false, error: "closed", message: "gone" });
  expect((await refused.route("cleanup"))?.status).toBe(409);
  expect(refused.store.agent("local", "a1")?.cleanup).toBeNull();

  const off = setup({});
  off.store.setConfig(
    {
      ...off.store.getConfig(),
      summaries: { ...off.store.getConfig().summaries, provider: "none" },
    },
    null,
  );
  expect((await off.route("cleanup"))?.status).toBe(409);
  expect(off.calls).toEqual([]);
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
  unlimited.length = 0;
  expect((await route("stop", { id: "s1", at: 5 }))?.status).toBe(200);
  // The runner waits up to 10 s for the harness's interrupt, as long as
  // Bun waits for a request without traffic.
  expect(unlimited).toHaveLength(1);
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

test("a runner that is too old for a request, or does not answer, gets the row's offer of Restart", async () => {
  const holder = { pid: 6, proto: 1, version: "/nix/store/old", startedAt: 1 };
  const run = {
    pid: 7,
    version: "/nix/store/old",
    startedAt: 1,
    bootId: "b",
    holder,
  };
  const old = setup({ run }, { ok: false, error: "unknown_request" });
  const res = await old.route("read", { turns: 0 });
  expect(res?.status).toBe(409);
  expect((await res?.json())?.error).toContain("Restart the agent");
  expect(old.store.agent("local", "a1")?.restart).toBe(
    "Its runner is too old for an action.",
  );
  // A runner of another process, as after a restart, has no offer.
  old.store.applySnapshot("local", snapshot({ run: { ...run, pid: 8 } }));
  expect(old.store.agent("local", "a1")?.restart).toBeNull();

  const hung = setup(
    { run, turns: 1, readTurns: 1 },
    { read: new Error("ama agent call ended with 124") },
  );
  expect((await hung.route("read", { turns: 0 }))?.status).toBe(502);
  expect(hung.store.agent("local", "a1")?.restart).toBe(
    "Its runner did not answer.",
  );
  // The next answer shows that the runner lives, so the offer goes.
  expect((await hung.route("unread"))?.status).toBe(200);
  expect(hung.store.agent("local", "a1")?.restart).toBeNull();
});

test("a machine that SSH cannot reach makes no offer of Restart", async () => {
  const holder = { pid: 6, proto: 1, version: "/nix/store/old", startedAt: 1 };
  const run = {
    pid: 7,
    version: "/nix/store/old",
    startedAt: 1,
    bootId: "b",
    holder,
  };
  const offline = setup({ run }, new Unreachable("ssh: connect timed out"));
  const res = await offline.route("read", { turns: 0 });
  expect(res?.status).toBe(502);
  expect((await res?.json())?.error).not.toContain("Restart");
  expect(offline.store.agent("local", "a1")?.restart).toBeNull();
});

const summary = (stateChangeSeq: number) => ({
  summary: { work: "w", status: "done" as const, next: "n", links: [] },
  ranAt: 1,
  lastActivity: null,
  stateChangeSeq,
  effort: "low",
  runMs: 1,
});

test("Restart sends the profile as config.yaml has it now, and keeps a silence and a summary that was up to date", async () => {
  const { route, runs, store } = setup({ seq: 4 });
  store.setSummary("local a1", summary(4));
  const view = store.agent("local", "a1");
  if (!view) throw new Error("no agent");
  expect(view.outdated).toBe(false);
  store.silence("local a1", view);
  const res = await route("restart");
  expect(res?.status).toBe(200);
  expect(await res?.json()).toEqual({
    workspace: "w1",
    agentId: "a1",
    conversation: "/agents/box/a1",
  });
  // The default config has no profile "fake", so the record's own stays.
  expect(runs).toEqual([{ args: ["agent", "restart", "a1"], stdin: "" }]);
  // The runner counts the restart as no change, so the silence and the
  // summary hold, until the harness starts a turn by itself.
  store.applySnapshot("local", snapshot({ seq: 4 }));
  expect(store.agent("local", "a1")).toMatchObject({
    silenced: true,
    outdated: false,
  });
  store.applySnapshot("local", snapshot({ seq: 5, activity: "working" }));
  expect(store.agent("local", "a1")).toMatchObject({
    silenced: false,
    outdated: true,
  });
});

test("a summary that was outdated before a restart stays outdated", async () => {
  const { route, store } = setup({ seq: 4 });
  store.setSummary("local a1", summary(3));
  expect(store.agent("local", "a1")?.outdated).toBe(true);
  expect((await route("restart"))?.status).toBe(200);
  store.applySnapshot("local", snapshot({ seq: 9 }));
  expect(store.agent("local", "a1")?.outdated).toBe(true);
});

test("rename and move send the runner's set request, and GET move lists the machine's workspaces", async () => {
  const { calls, route } = setup({});
  expect((await route("rename", { name: "  new name " }))?.status).toBe(200);
  expect(calls[0]?.request).toMatchObject({ type: "set", name: "new name" });
  expect((await route("rename", { name: " " }))?.status).toBe(400);

  const list = await route("move", {}, "GET");
  expect(await list?.json()).toEqual({
    workspaces: [
      { id: "w1", name: "one" },
      { id: "w2", name: "two" },
    ],
  });
  expect((await route("move", { workspace: "w2" }))?.status).toBe(200);
  expect(calls[1]?.request).toMatchObject({
    type: "set",
    workspace: { id: "w2", name: "two", folder: "/two" },
  });
  expect((await route("move", { workspace: "w9" }))?.status).toBe(404);
  expect(calls).toHaveLength(2);
});

/** The models of the program, for the model switch. */
const MODELS: ModelChoice[] = [
  {
    id: "opus",
    model: "claude-opus-5-5",
    efforts: ["low", "high"],
    defaultEffort: null,
  },
  { id: "haiku", model: "claude-haiku-5-5", efforts: [], defaultEffort: null },
];

test("the model switch sends set with a model and effort of the program's list", async () => {
  const { calls, route } = setup({ harness: "claude", model: "haiku" });
  expect(
    (await route("model", { model: "opus", effort: "high" }))?.status,
  ).toBe(200);
  expect(calls[0]?.request).toMatchObject({
    type: "set",
    model: "opus",
    effort: "high",
  });
  expect((await route("model", { model: "haiku", effort: null }))?.status).toBe(
    200,
  );
  expect(calls[1]?.request).toMatchObject({
    type: "set",
    model: "haiku",
    effort: null,
  });
  // What the list does not hold never reaches the runner.
  expect((await route("model", { model: "sonnet" }))?.status).toBe(400);
  expect((await route("model", { model: "opus", effort: "max" }))?.status).toBe(
    400,
  );
  expect(
    (await route("model", { model: "haiku", effort: "low" }))?.status,
  ).toBe(400);
  expect(calls).toHaveLength(2);
});

test("GET mode lists the harness's permission modes, and POST mode sends set", async () => {
  const { calls, route, store } = setup({
    harness: "codex",
    permissionMode: "auto",
  });
  expect(await (await route("mode", {}, "GET"))?.json()).toEqual({
    current: "auto",
    modes: ["full-access", "auto", "read-only", "plan"],
    asksNothing: "full-access",
  });
  // The row shows a mode that may ask.
  expect(store.agent("local", "a1")?.record.runner).toMatchObject({
    permissionMode: "auto",
    asks: true,
  });
  expect((await route("mode", { mode: "full-access" }))?.status).toBe(200);
  expect(calls[0]?.request).toMatchObject({
    type: "set",
    permissionMode: "full-access",
  });
  expect((await route("mode", { mode: "bypassPermissions" }))?.status).toBe(
    400,
  );
  expect(calls).toHaveLength(1);

  const pi = setup({ harness: "pi" });
  expect((await pi.route("mode", {}, "GET"))?.status).toBe(409);
  expect((await pi.route("mode", { mode: "auto" }))?.status).toBe(400);
  expect(pi.store.agent("local", "a1")?.record.runner?.asks).toBe(false);
});

const claude = (value: string, configDir = "/config"): Conversation => ({
  source: "ama:claude",
  agent: "claude",
  kind: "id",
  value,
  configDir,
});

/** A prompt entry at the offset, with the harness's ID `id`. */
const prompt = (at: number, id?: string): Entry[] => [
  {
    kind: "prompt",
    text: " Try again. ",
    absorbed: false,
    images: [],
    time: null,
    at,
    n: 0,
    ...(id && { id }),
  },
];

test("rewind names the prompt by its harness ID, and its text goes back to the box", async () => {
  const { calls, route } = setup(
    { harness: "claude", conversation: claude("c1") },
    { ok: true },
    new Map([
      [40, prompt(40, "u1")],
      [80, prompt(80)],
    ]),
  );
  const res = await route("rewind", { at: 40, files: true });
  expect(res?.status).toBe(200);
  expect(await res?.json()).toEqual({
    text: "Try again.",
    prompts: [],
    files: true,
  });
  expect(calls.map((c) => c.request)).toMatchObject([
    { type: "rewind", conversation: "c1", prompt: "u1", files: true },
  ]);
  // A line without such a prompt, such as one that a terminal wrote, sends nothing.
  expect((await route("rewind", { at: 80, files: false }))?.status).toBe(409);
  expect((await route("rewind", { at: 81, files: false }))?.status).toBe(409);
  expect((await route("rewind", { at: 40 }))?.status).toBe(400);
  expect(calls).toHaveLength(1);
});

test("rewind stops a working agent first, and the box gets the queued prompts", async () => {
  const answers = (rewind: RunnerAnswer) => ({
    interrupt: {
      ok: true as const,
      prompts: [{ id: "q1", text: "next", images: [], held: false }],
    },
    // The turn ended.
    get: { ok: true as const, record: { activity: "idle" } },
    rewind,
  });
  const lines = new Map([[40, prompt(40, "u1")]]);
  const working = {
    harness: "claude" as const,
    conversation: claude("c1"),
    activity: "working" as const,
  };
  const { calls, route } = setup(working, answers({ ok: true }), lines);
  const res = await route("rewind", { at: 40, files: false });
  expect(await res?.json()).toEqual({
    text: "Try again.",
    prompts: [{ id: "q1", text: "next", images: [], held: false }],
    files: false,
  });
  expect(calls.map((c) => c.request.type)).toEqual([
    "interrupt",
    "get",
    "rewind",
  ]);
  // A refused rewind still hands the queued prompts back.
  const refused = setup(
    working,
    answers({ ok: false, error: "failed", message: "Claude refused" }),
    lines,
  );
  const failed = await refused.route("rewind", { at: 40, files: false });
  expect(failed?.status).toBe(409);
  expect(await failed?.json()).toEqual({
    error: "Claude refused",
    prompts: [{ id: "q1", text: "next", images: [], held: false }],
  });
});

test("each call of a request with the page's ID runs once per ID, also when the page sends it again", async () => {
  const lines = new Map([[40, prompt(40, "u1")]]);
  const working = {
    harness: "claude" as const,
    conversation: claude("c1"),
    activity: "working" as const,
  };
  const { calls, route } = setup(
    working,
    {
      interrupt: { ok: true, prompts: [] },
      get: { ok: true, record: { activity: "idle" } },
    },
    lines,
  );
  const body = { id: "p1", at: 40, files: false };
  await route("rewind", body);
  await route("rewind", body);
  // A get changes nothing, so it needs no ID.
  const changes = calls.filter((c) => c.request.type !== "get");
  expect(changes.map((c) => c.request.id)).toEqual([
    "p1 interrupt",
    "p1 rewind",
    "p1 interrupt",
    "p1 rewind",
  ]);
  // The time is the call's, not the prompt's offset.
  expect(changes[1]?.request.at).toBeGreaterThan(40);
  // A rename without the page's ID gets an ID of its own.
  await route("rename", { name: "x" });
  expect(calls.at(-1)?.request.id).toBeString();
  expect(calls.at(-1)?.request.id).not.toStartWith("p1");
});

test("a resume list's pick switches the agent onto the conversation, in its config folder", async () => {
  const listed = [{ id: "c2", title: null, prompt: "hi", updatedAt: 1 }];
  const own = { ...claude("c1"), rewind: { prompt: "u1", bytes: 9 } };
  const { calls, route } = setup(
    { harness: "claude", conversation: own },
    { ok: true },
    new Map(),
    listed,
  );
  const res = await route("resume", { session: "c2" });
  expect(await res?.json()).toEqual({ session: "c2" });
  // The kept rewind stays with the old conversation.
  expect(calls[0]?.request).toMatchObject({
    type: "switch",
    conversation: "c1",
    to: claude("c2"),
  });
  expect(calls[0]?.request.to).not.toHaveProperty("rewind");
  // Only a conversation that the list finds, since the harness cannot
  // start on another.
  expect((await route("resume", { session: "c3" }))?.status).toBe(400);
  expect((await route("resume", { session: "c1" }))?.status).toBe(409);
  expect((await route("resume", { session: "a b" }))?.status).toBe(400);
  expect(calls).toHaveLength(1);
});

test("a switch onto a conversation that another agent holds names that agent", async () => {
  const text = 'the agent "other" (s1:a2) holds the conversation c2';
  const { route } = setup(
    { harness: "codex", conversation: { ...claude("c1"), agent: "codex" } },
    { ok: false, error: "held", message: text },
    new Map(),
    [{ id: "c2", title: null, prompt: "hi", updatedAt: 1 }],
  );
  const res = await route("resume", { session: "c2" });
  expect(res?.status).toBe(409);
  expect(await res?.json()).toEqual({ error: text });
});

let configDir: string;
beforeAll(async () => {
  configDir = await mkdtemp(join(tmpdir(), "ama-requests-"));
});
afterAll(() => rm(configDir, { recursive: true }));

test("an edit writes its copy and switches the agent onto it", async () => {
  const id = "bfa9e999-fa57-4377-b535-8ea04c945b40";
  const fixture = join(
    import.meta.dir,
    "../conversation/fixtures/claude/edit.jsonl",
  );
  const text = await readFile(fixture, "utf8");
  const folder = join(configDir, "projects", "-work");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${id}.jsonl`), text);
  const at = Buffer.byteLength(text.split("\n")[0] ?? "") + 1;
  const { calls, route } = setup({
    harness: "claude",
    conversation: claude(id, configDir),
  });
  const res = await route("edit", { session: id, at, n: 0, text: "Lime." });
  expect(res?.status).toBe(200);
  const { session } = await (res as Response).json();
  expect(session).not.toBe(id);
  expect(calls[0]?.request).toMatchObject({
    type: "switch",
    conversation: id,
    to: claude(session, configDir),
  });
  expect(await readFile(join(folder, `${session}.jsonl`), "utf8")).toContain(
    '"text":"Lime."',
  );
  // An edit made on the page of another conversation changes nothing.
  const old = await route("edit", { session: "c0", at, n: 0, text: "x" });
  expect(old?.status).toBe(409);
  expect(calls).toHaveLength(1);
});
