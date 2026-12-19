import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../conversation/entries.ts";
import type { Page } from "../conversation/read.ts";
import { DEFAULT_PROFILES } from "../runner/profiles.ts";
import type { AgentRecord, Conversation } from "../runner/record.ts";
import { Cleaner, type CleanupClient, realCleanupClient } from "./cleanup.ts";
import { ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import { until } from "./fixtures/until.ts";
import { Switcher } from "./harness.ts";
import {
  type MachineClient,
  type RunnerAnswer,
  type Target,
  Unreachable,
} from "./machine.ts";
import type { ModelChoice } from "./programs.ts";
import { agentOf } from "./records.ts";
import { runnerRoute } from "./requests.ts";
import { listSessions, type Session } from "./sessions.ts";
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
  workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
  agents: [agentOf(record(fields))],
});

/**
 * A store with the agent, and a machine client that answers each call with
 * `answer`, with what `answer` gives for the request's type, or with what
 * it returns for the request. Each cleanup check finds the cleanup done.
 */
function setup(
  fields: Partial<AgentRecord>,
  answer:
    | RunnerAnswer
    | Error
    | Record<string, RunnerAnswer | Error>
    | ((
        request: Record<string, unknown>,
      ) => RunnerAnswer | Promise<RunnerAnswer>) = {
    ok: true,
  },
  /** What the transcript holds at each offset. */
  lines: Map<number, Entry[]> = new Map(),
  /** The conversations that the resume list finds. */
  sessions: Session[] = [],
  /** Custom reply for `machine.run(args, stdin)` when needed by a test. */
  runAnswer?: (args: string[], stdin: unknown) => string | undefined,
  /** What `newestPage` returns when called. */
  newestPage?: Page | null,
  /** The target machine, defaulting to this machine (`local`). */
  target: Target = local,
) {
  const store = new Store([target]);
  store.applySnapshot(target.id, snapshot(fields));
  const calls: { id: string; request: Record<string, unknown> }[] = [];
  /** The files that `ama agent save` got, by their paths. */
  const saved = new Map<string, { args: string[]; bytes: unknown }>();
  /** The other machine commands, with their stdin. */
  const runs: { args: string[]; stdin: unknown }[] = [];
  const machine: MachineClient = {
    async call(id, request) {
      calls.push({ id, request });
      if (answer instanceof Error) throw answer;
      if (typeof answer === "function") return answer(request);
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
        const custom = runAnswer?.(args, bytes);
        if (custom !== undefined) return custom;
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
  const machines = new Map([[target.id, machine]]);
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
  const switcher = new Switcher(store, machines);
  const route = (
    action: string,
    body: unknown = {},
    method = "POST",
    headers: Record<string, string> = {},
  ) =>
    runnerRoute(
      // A GET's body goes into the query.
      new Request(
        `http://127.0.0.1/?${method === "GET" ? new URLSearchParams(body as Record<string, string>) : ""}`,
        {
          method,
          headers: {
            host: "127.0.0.1",
            origin: "http://127.0.0.1",
            "content-type": "application/json",
            ...headers,
          },
          body: method === "GET" ? undefined : JSON.stringify(body),
        },
      ),
      server,
      { machine: target.label, pane: "a1", action },
      store,
      [target],
      machines,
      cleaner,
      switcher,
      {
        lineEntries: async (_agent, _ssh, at) => lines.get(at) ?? null,
        newestPage: async () => newestPage ?? null,
        olderPage: async () => null,
      },
      new ClosedList([]),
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
    new Switcher(store, new Map()),
    {
      lineEntries: async () => null,
      newestPage: async () => null,
      olderPage: async () => null,
    },
    new ClosedList([]),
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
    waits: 0,
    waitsEnd: false,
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

test("close-and-cleanup cancels the agent's waits before it closes, and the Close dialog counts them", async () => {
  const wait = {
    id: "w1",
    agent: "a1",
    setAt: 1,
    by: 2,
    check: null,
    every: 120_000,
    prompt: "look",
    fired: null,
    error: null,
  };
  const { calls, route, runs, store } = setup({ waits: [wait, wait] });
  const plan = await route("close", {}, "GET");
  expect(await plan?.json()).toMatchObject({ waits: 2 });
  expect((await route("cleanup"))?.status).toBe(200);
  store.applySnapshot(
    "local",
    snapshot({ activity: "idle", turns: 1, seq: 2, waits: [wait] }),
  );
  await until(() => calls.length === 2, "the close");
  expect(runs.map((r) => r.args)).toEqual([
    ["wait", "cancel", "--agent", "a1"],
  ]);
});

test("the Close dialog says when a close ends the waits with a scratch agent's folder", async () => {
  const wait = {
    id: "w1",
    agent: "a1",
    setAt: 1,
    by: 2,
    check: null,
    every: 120_000,
    prompt: "look",
    fired: null,
    error: null,
  };
  const scratchDir = await mkdtemp(join(tmpdir(), "ama-scratch-"));
  const cwd = join(scratchDir, "a1");
  const { route, store } = setup({ waits: [wait], cwd });
  store.setConfig({ ...DEFAULT_CONFIG, scratchDir }, null);
  // A folder that went already ends nothing.
  expect(await (await route("close", {}, "GET"))?.json()).toMatchObject({
    waitsEnd: false,
  });
  await mkdir(cwd);
  expect(await (await route("close", {}, "GET"))?.json()).toMatchObject({
    waits: 1,
    waitsEnd: true,
  });
  await rm(scratchDir, { recursive: true });
  const elsewhere = setup({ waits: [wait] });
  expect(
    await (await elsewhere.route("close", {}, "GET"))?.json(),
  ).toMatchObject({ waits: 1, waitsEnd: false });
});

test("cancel-wait cancels one of the agent's own waits on its machine", async () => {
  const wait = {
    id: "w1",
    agent: "a1",
    setAt: 1,
    by: 2,
    check: null,
    every: 120_000,
    prompt: "look",
    fired: null,
    error: null,
  };
  const { route, runs } = setup({ waits: [wait] });
  expect((await route("cancel-wait", { wait: "w1" }))?.status).toBe(200);
  expect((await route("cancel-wait", { wait: "w2" }))?.status).toBe(404);
  expect((await route("cancel-wait", {}))?.status).toBe(404);
  expect(runs.map((r) => r.args)).toEqual([["wait", "cancel", "w1"]]);
});

test("close-and-cleanup reads an Antigravity transcript and closes once Codex reports CLEANUP_DONE", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-agy-cleanup-"));
  const sessionId = "251d48de-9a55-4ef3-b0ed-f73d8ab69066";
  const logs = join(
    dir,
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  await mkdir(logs, { recursive: true });
  await writeFile(
    join(logs, "transcript_full.jsonl"),
    `${[
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-26T12:00:00Z",
        content: "<USER_REQUEST>\n/cleanup\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-26T12:00:05Z",
        model: "gemini-3.8-flash-high",
        content: "Cleanup complete. Removed scratch files; no workers left.",
      }),
    ].join("\n")}\n`,
  );
  try {
    const fields: Partial<AgentRecord> = {
      harness: "antigravity",
      conversation: {
        source: "ama:antigravity",
        agent: "antigravity",
        kind: "id",
        value: sessionId,
        configDir: dir,
      },
    };
    const store = new Store([local]);
    store.applySnapshot("local", snapshot(fields));
    const calls: { id: string; request: Record<string, unknown> }[] = [];
    const machine: MachineClient = {
      async call(id, request) {
        calls.push({ id, request });
        return { ok: true };
      },
      async run() {
        return "";
      },
      stream: () => ({ stop() {} }),
      stop() {},
    };
    const machines = new Map([["local", machine]]);
    const classified: { harness: string | null | undefined; text: string }[] =
      [];
    const cleaner = new Cleaner(
      store,
      {
        readTranscript: realCleanupClient.readTranscript,
        classifyCleanup: async ({ agent, text }) => {
          classified.push({ harness: agent.harness, text });
          return "CLEANUP_DONE";
        },
      },
      machines,
    );
    const res = await runnerRoute(
      new Request("http://127.0.0.1/", {
        method: "POST",
        headers: {
          host: "127.0.0.1",
          origin: "http://127.0.0.1",
          "content-type": "application/json",
        },
        body: "{}",
      }),
      server,
      { machine: "box", pane: "a1", action: "cleanup" },
      store,
      [local],
      machines,
      cleaner,
      new Switcher(store, machines),
      {
        lineEntries: async () => [],
        newestPage: async () => null,
        olderPage: async () => null,
      },
      new ClosedList([]),
      async () => [],
      async () => ({ models: [], commands: [] }),
    );
    expect(res.status).toBe(200);
    expect(calls[0]?.request).toMatchObject({
      type: "prompt",
      text: "/cleanup",
      images: [],
      mode: "queue",
    });
    store.applySnapshot(
      "local",
      snapshot({ ...fields, activity: "idle", turns: 1, seq: 2 }),
    );
    await until(() => calls.length === 2, "the Antigravity close");
    expect(classified).toEqual([
      {
        harness: "antigravity",
        text: "User:\n/cleanup\n\nAgent:\nCleanup complete. Removed scratch files; no workers left.",
      },
    ]);
    expect(calls[1]?.request).toMatchObject({ type: "close" });
    expect(store.agent("local", "a1")?.cleanup).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
    const store = new Store([local]);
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
  expect((await route("steer-queue", { id: "sq1", at: 6 }))?.status).toBe(200);
  expect(unlimited).toHaveLength(2);
  expect(calls.map((c) => c.request)).toMatchObject([
    { type: "interrupt", id: "s1", at: 5 },
    { type: "dequeue", prompt: "p1" },
    { type: "steer-queue", id: "sq1", at: 6 },
  ]);
});

test("stop rewinds the last prompt back into the box when the agent has not replied yet", async () => {
  const conv = claude("c1");
  const idleRecord = record({
    harness: "claude",
    conversation: conv,
    activity: "idle",
  });
  const PNG = "data:image/png;base64,iVBORw0KGgo=";
  const pageWith = (entries: Entry[]): Page => ({
    entries,
    before: null,
    end: 200,
  });
  const promptEntry = (
    at: number,
    id: string,
    text = "Oops typo.",
    extra: Partial<Extract<Entry, { kind: "prompt" }>> = {},
  ): Entry => ({
    kind: "prompt",
    text,
    absorbed: false,
    images: [],
    time: null,
    at,
    n: 0,
    id,
    ...extra,
  });

  // Unreplied prompt followed only by thinking, context, and Interrupted divider -> rewinds.
  const unanswered = setup(
    { harness: "claude", conversation: conv, activity: "working" },
    {
      interrupt: {
        ok: true,
        prompts: [{ id: "q1", text: "queued", images: [], held: false }],
      },
      get: { ok: true, record: idleRecord },
      rewind: { ok: true },
    },
    new Map([
      [
        40,
        [
          promptEntry(40, "u1", " [Image #3] Oops typo. ", {
            images: [{ mime: "image/png", bytes: 8, data: PNG }],
          }),
        ],
      ],
    ]),
    [],
    undefined,
    pageWith([
      promptEntry(40, "u1", " [Image #3] Oops typo. ", {
        imageLine: { at: 30, bytes: 2_000_000, count: 1 },
      }),
      { kind: "thinking", text: "thinking...", time: null, at: 50, n: 0 },
      {
        kind: "context",
        label: "hook",
        text: "hook output",
        time: null,
        at: 60,
        n: 0,
      },
      {
        kind: "divider",
        label: "Interrupted",
        text: "",
        time: null,
        at: 70,
        n: 0,
      },
    ]),
  );
  const res = await unanswered.route("stop", { id: "s1", at: 5 });
  expect(res?.status).toBe(200);
  expect(await res?.json()).toEqual({
    ok: true,
    prompts: [{ id: "q1", text: "queued", images: [], held: false }],
    rewound: {
      at: 40,
      text: "[Image #3] Oops typo.",
      images: [PNG],
      missingImages: 0,
    },
  });
  expect(unanswered.calls.map((c) => c.request)).toMatchObject([
    { type: "interrupt", id: "s1", at: 5 },
    { type: "get" },
    {
      type: "rewind",
      id: "s1 rewind",
      conversation: "c1",
      prompt: "u1",
      files: false,
    },
  ]);

  // Any reply, tool call, or compaction after the prompt stops the auto-rewind.
  for (const blocking of [
    { kind: "reply", text: "Hi", final: true, time: null, at: 50, n: 0 },
    {
      kind: "reply",
      text: "Working...",
      final: false,
      time: null,
      at: 50,
      n: 0,
    },
    {
      kind: "call",
      id: "c1",
      tool: "Bash",
      title: "ls",
      input: "ls",
      time: null,
      at: 50,
      n: 0,
    },
    {
      kind: "divider",
      label: "Compacted",
      text: "summary",
      time: null,
      at: 50,
      n: 0,
    },
  ] satisfies Entry[]) {
    const replied = setup(
      { harness: "claude", conversation: conv, activity: "working" },
      {
        interrupt: { ok: true, prompts: [] },
        get: { ok: true, record: idleRecord },
      },
      new Map(),
      [],
      undefined,
      pageWith([promptEntry(40, "u1"), blocking]),
    );
    const out = await replied.route("stop", { id: "s2", at: 6 });
    expect(await out?.json()).toEqual({ ok: true, prompts: [] });
    expect(replied.calls.map((c) => c.request.type)).toEqual([
      "interrupt",
      "get",
    ]);
  }

  // A steered Codex prompt sharing its turn ID with an earlier prompt does not rewind both.
  const steered = setup(
    { harness: "codex", conversation: conv, activity: "working" },
    {
      interrupt: { ok: true, prompts: [] },
      get: { ok: true, record: { ...idleRecord, harness: "codex" } },
    },
    new Map(),
    [],
    undefined,
    pageWith([
      promptEntry(20, "turn-1", "First"),
      {
        kind: "call",
        id: "call-1",
        tool: "shell",
        title: "ls",
        input: "ls",
        time: null,
        at: 30,
        n: 0,
      },
      promptEntry(40, "turn-1", "Steered"),
    ]),
  );
  expect(
    await (await steered.route("stop", { id: "s3", at: 7 }))?.json(),
  ).toEqual({ ok: true, prompts: [] });
  expect(steered.calls.map((c) => c.request.type)).toEqual([
    "interrupt",
    "get",
  ]);

  // So does one steered into the turn of a merge as a prompt.
  const steeredMerge = setup(
    { harness: "codex", conversation: conv, activity: "working" },
    {
      interrupt: { ok: true, prompts: [] },
      get: { ok: true, record: { ...idleRecord, harness: "codex" } },
    },
    new Map(),
    [],
    undefined,
    pageWith([
      {
        kind: "divider",
        label: "Merged from b",
        text: "We found the leak.",
        time: null,
        at: 20,
        n: 0,
        id: "turn-1",
        merge: {
          id: "bm-00000000-0000-4000-8000-000000000000",
          way: "message",
          source: { agent: "b", name: "b", harness: "codex", model: null },
          upto: 9,
          as: "prompt",
        },
      },
      promptEntry(40, "turn-1", "Steered"),
    ]),
  );
  expect(
    await (await steeredMerge.route("stop", { id: "s4", at: 8 }))?.json(),
  ).toEqual({ ok: true, prompts: [] });
  expect(steeredMerge.calls.map((c) => c.request.type)).toEqual([
    "interrupt",
    "get",
  ]);

  // A refused rewind leaves the stop successful and reports rewindError.
  const refused = setup(
    { harness: "claude", conversation: conv, activity: "working" },
    {
      interrupt: { ok: true, prompts: [] },
      get: { ok: true, record: idleRecord },
      rewind: { ok: false, error: "failed", message: "Claude refused" },
    },
    new Map(),
    [],
    undefined,
    pageWith([promptEntry(40, "u1", "Oops")]),
  );
  const failed = await refused.route("stop", { id: "s4", at: 8 });
  expect(failed?.status).toBe(200);
  expect(await failed?.json()).toEqual({
    ok: true,
    prompts: [],
    rewindError: "Claude refused",
  });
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
  store.applyAgentMeta("local", "a1", {
    summary: summary(4),
    silence: { at: Date.now(), stateChangeSeq: 4 },
  });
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
  expect((await route("model", { model: "haiku", fast: true }))?.status).toBe(
    400,
  );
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

/** The chain of a conversation after a harness switch. */
const CHAIN = {
  marker: "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
  earlier: [
    {
      conversation: claude("old"),
      marker: null,
      start: 0,
      end: 9,
      profile: "claude",
      model: null,
      switchedAt: 1,
    },
  ],
};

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
  const own = {
    ...claude("c1"),
    rewind: { prompt: "u1", bytes: 9 },
    ...CHAIN,
  };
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
  // Another conversation has no chain.
  expect(calls[0]?.request.to).not.toHaveProperty("marker");
  expect(calls[0]?.request.to).not.toHaveProperty("earlier");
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

test("an Antigravity resume checks the runner's session list and switches in the agent's data folder", async () => {
  const own = {
    source: "ama:antigravity",
    agent: "antigravity" as const,
    kind: "id" as const,
    value: "s1",
    configDir: "/g/ama/a1",
    rewind: { prompt: "2", bytes: 42 },
  };
  const calls: { id: string; request: Record<string, unknown> }[] = [];
  const machine: MachineClient = {
    async call(id, request) {
      calls.push({ id, request });
      if (request.type === "sessions") {
        return {
          ok: true,
          sessions: [
            { id: "s1", cwd: "/work", title: "Current", updatedAt: 2 },
            { id: "s2", cwd: "/work", title: "Previous", updatedAt: 1 },
            { id: "s3", cwd: "/other", title: "Other folder", updatedAt: 3 },
          ],
        };
      }
      return { ok: true };
    },
    async run() {
      return "";
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const store = new Store([local]);
  store.applySnapshot(
    "local",
    snapshot({ harness: "antigravity", cwd: "/work", conversation: own }),
  );
  const machines = new Map([["local", machine]]);
  const post = (body: unknown) =>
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
      { machine: "box", pane: "a1", action: "resume" },
      store,
      [local],
      machines,
      new Cleaner(
        store,
        {
          readTranscript: async () => ({
            lastActivity: null,
            excerpt: "",
            firstPrompt: null,
            context: null,
          }),
          classifyCleanup: async () => "CLEANUP_DONE",
        },
        machines,
      ),
      new Switcher(store, machines),
      {
        lineEntries: async () => [],
        newestPage: async () => null,
        olderPage: async () => null,
      },
      new ClosedList([]),
      listSessions,
      async () => ({ models: [], commands: [] }),
    );

  const res = await post({ session: "s2" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ session: "s2" });
  expect(calls[0]).toEqual({ id: "a1", request: { type: "sessions" } });
  expect(calls[1]?.request).toMatchObject({
    type: "switch",
    conversation: "s1",
    to: {
      source: "ama:antigravity",
      agent: "antigravity",
      kind: "id",
      value: "s2",
      configDir: "/g/ama/a1",
    },
  });
  expect(calls[1]?.request.to).not.toHaveProperty("rewind");

  // A session from another folder is not offered and is refused before switching.
  expect((await post({ session: "s3" })).status).toBe(400);
  expect((await post({ session: "s1" })).status).toBe(409);
  expect(calls.filter((c) => c.request.type === "switch")).toHaveLength(1);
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
    conversation: { ...claude(id, configDir), ...CHAIN },
  });
  // The page's offset: the earlier stint's own part of 9 bytes comes first,
  // and the edit copies the line at its own offset in the newest stint.
  const res = await route("edit", {
    session: id,
    at: 9 + at,
    n: 0,
    text: "Lime.",
  });
  expect(res?.status).toBe(200);
  const { session } = await (res as Response).json();
  expect(session).not.toBe(id);
  expect(calls[0]?.request).toMatchObject({
    type: "switch",
    conversation: id,
    // The copy keeps the chain.
    to: { ...claude(session, configDir), ...CHAIN },
  });
  expect(await readFile(join(folder, `${session}.jsonl`), "utf8")).toContain(
    '"text":"Lime."',
  );
  // An edit made on the page of another conversation changes nothing.
  const old = await route("edit", {
    session: "c0",
    at: 9 + at,
    n: 0,
    text: "x",
  });
  expect(old?.status).toBe(409);
  expect(calls).toHaveLength(1);
});

test("an Antigravity edit runs edit-copy on the agent's machine, switches to the copy, and surfaces refusals as 409", async () => {
  const id = "55555555-5555-5555-5555-555555555555";
  const copyId = "66666666-6666-6666-6666-666666666666";
  const agyConv: Conversation = {
    source: "ama:antigravity",
    agent: "antigravity",
    kind: "id",
    value: id,
    configDir: join(configDir, "ama/agy-edit"),
  };
  let nextReply = JSON.stringify({ ok: true, session: copyId });
  const { calls, runs, route } = setup(
    { harness: "antigravity", conversation: agyConv },
    { ok: true },
    new Map(),
    [],
    (args) => (args[1] === "edit-copy" ? nextReply : undefined),
  );
  const res = await route("edit", {
    session: id,
    at: 42,
    n: 1,
    text: "Edited reply.",
  });
  expect(res?.status).toBe(200);
  expect(await res?.json()).toEqual({ session: copyId });
  expect(runs[0]?.args).toEqual(["agent", "edit-copy"]);
  expect(JSON.parse(String(runs[0]?.stdin))).toEqual({
    configDir: agyConv.configDir,
    session: id,
    at: 42,
    n: 1,
    text: "Edited reply.",
  });
  expect(calls[0]?.request).toMatchObject({
    type: "switch",
    conversation: id,
    to: { ...agyConv, value: copyId },
  });

  // A refusal from edit-copy becomes 409 without switching.
  nextReply = JSON.stringify({
    ok: false,
    refused: true,
    error: "Antigravity keeps a signed thought on this reply",
  });
  const refused = await route("edit", {
    session: id,
    at: 42,
    n: 1,
    text: "Edited again.",
  });
  expect(refused?.status).toBe(409);
  expect(await refused?.json()).toEqual({
    error: "Antigravity keeps a signed thought on this reply",
  });
  expect(calls).toHaveLength(1);

  // An edit while a rewind is pending is refused before running edit-copy.
  const pending = setup(
    {
      harness: "antigravity",
      conversation: { ...agyConv, rewind: { prompt: "2", bytes: 100 } },
    },
    { ok: true },
  );
  const blocked = await pending.route("edit", {
    session: id,
    at: 0,
    n: 0,
    text: "Blocked.",
  });
  expect(blocked?.status).toBe(409);
  expect(pending.runs).toHaveLength(0);

  // When the runner refuses switch after edit-copy, the unused copy is dropped.
  const switchRefused = setup(
    { harness: "antigravity", conversation: agyConv },
    { ok: false, error: "busy", message: "a turn is running" },
    new Map(),
    [],
    (args) =>
      args[1] === "edit-copy"
        ? JSON.stringify({ ok: true, session: copyId })
        : undefined,
  );
  const busy = await switchRefused.route("edit", {
    session: id,
    at: 42,
    n: 1,
    text: "While busy.",
  });
  expect(busy?.status).toBe(409);
  expect(switchRefused.runs).toHaveLength(2);
  expect(switchRefused.runs[1]?.args).toEqual(["agent", "edit-copy"]);
  expect(JSON.parse(String(switchRefused.runs[1]?.stdin))).toEqual({
    drop: true,
    configDir: agyConv.configDir,
    session: copyId,
  });
});

test("a remote edit-copy error reaches the user as 502 without switching", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-req-edit-"));
  try {
    const bin = join(dir, "bin");
    await mkdir(bin);
    const amaPath = join(bin, "ama");
    await writeFile(amaPath, "#!/bin/sh\nexit 2\n");
    await chmod(amaPath, 0o755);
    const fakeSsh = join(bin, "fake-ssh");
    await writeFile(
      fakeSsh,
      `#!/bin/sh\nshift\nPATH=${JSON.stringify(`${bin}:${process.env.PATH}`)} exec "$@"\n`,
    );
    await chmod(fakeSsh, 0o755);
    const remote: Target = {
      id: "agent-3",
      label: "agent-3",
      ssh: [fakeSsh, "agent-3"],
      session: "s1",
    };
    const conv: Conversation = {
      source: "ama:claude",
      agent: "claude",
      kind: "id",
      value: "s-remote",
      configDir: dir,
    };
    const { calls, route } = setup(
      { harness: "claude", conversation: conv },
      { ok: true },
      new Map(),
      [],
      undefined,
      undefined,
      remote,
    );
    const missing = await route("edit", {
      session: "s-remote",
      at: 0,
      n: 0,
      text: "New text.",
    });
    expect(missing?.status).toBe(502);
    expect(await missing?.json()).toEqual({
      error:
        "agent-3's ama has no query edit-copy; the next live sync brings it",
    });
    expect(calls).toHaveLength(0);

    // Bad JSON also refuses with 502 and never switches.
    await writeFile(amaPath, "#!/bin/sh\ncat >/dev/null\nprintf 'not-json'\n");
    const bad = await route("edit", {
      session: "s-remote",
      at: 0,
      n: 0,
      text: "New text.",
    });
    expect(bad?.status).toBe(502);
    expect(
      ((await bad?.json()) as { error?: string } | undefined)?.error,
    ).toContain("agent-3 answered query edit-copy with bad JSON");
    expect(calls).toHaveLength(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The harness switch

/** A Claude agent on c1, with the opus window of its record, and a second Claude profile. */
function switching(
  answer: Parameters<typeof setup>[1],
  fields: Partial<AgentRecord> = {},
) {
  const found = setup(
    {
      harness: "claude",
      profile: { name: "claude", command: "claude", args: [], env: {} },
      conversation: claude("c1"),
      model: "opus",
      context: { tokens: 5, window: 1000 },
      ...fields,
    },
    answer,
  );
  found.store.setConfig(
    {
      ...DEFAULT_CONFIG,
      profiles: {
        ...DEFAULT_PROFILES,
        "claude-work": {
          harness: "claude",
          command: "claude-work",
          args: [],
          env: { CLAUDE_CONFIG_DIR: "/work" },
          permissionMode: "plan",
        },
      },
    },
    null,
  );
  return found;
}

/** The runner's request harness for claude-work's opus at high. */
const TO_WORK = {
  type: "harness",
  conversation: "c1",
  profile: {
    harness: "claude",
    name: "claude-work",
    command: "claude-work",
    args: [],
    env: { CLAUDE_CONFIG_DIR: "/work" },
  },
  model: "opus",
  effort: "high",
  permissionMode: "plan",
};
const PICK = { profile: "claude-work", model: "opus", effort: "high" };
const COUNTS = { prompts: 3, replies: 3, calls: 2 };

test("GET harness answers the preview's counts and estimate, the next model's window, and what ends", async () => {
  const { calls, route } = switching(
    { ok: true, counts: COUNTS, estimate: 950 },
    { background: ["a shell"] },
  );
  const res = await route("harness", PICK, "GET");
  expect(await res.json()).toEqual({
    counts: COUNTS,
    estimate: 950,
    window: 1000,
    // Over 90% of the window.
    tooLarge: true,
    canCompact: true,
    background: ["a shell"],
    // claude-work's own mode (switchedMode).
    permissionMode: "plan",
    empty: false,
    refused: null,
  });
  expect(calls[0]?.request).toMatchObject({ ...TO_WORK, preview: true });
  // A pick that the profile's program does not offer never reaches the runner.
  expect((await route("harness", { ...PICK, model: "x" }, "GET")).status).toBe(
    400,
  );
  expect((await route("harness", { model: "opus" }, "GET")).status).toBe(400);
  expect(calls).toHaveLength(1);
});

test("GET harness passes on that the agent holds nothing yet", async () => {
  const zero = { prompts: 0, replies: 0, calls: 0 };
  const { route } = switching({
    ok: true,
    counts: zero,
    estimate: 0,
    empty: true,
  });
  const plan = await (await route("harness", PICK, "GET")).json();
  expect(plan).toMatchObject({ counts: zero, estimate: 0, empty: true });
});

test("GET harness names the mode after the switch: plan stays plan where the next harness has it, and another mode takes the next profile's", async () => {
  const toCodex = async (permissionMode: string) => {
    const { route } = switching(
      { ok: true, counts: COUNTS, estimate: 10 },
      { permissionMode },
    );
    const res = await route("harness", { ...PICK, profile: "codex" }, "GET");
    expect(res.status).toBe(200);
    return (await res.json()).permissionMode;
  };
  expect(await toCodex("plan")).toBe("plan");
  expect(await toCodex("auto")).toBe("full-access");
});

test("GET harness names the runner's refusal, and a Pi agent cannot compact first", async () => {
  const busy = switching({
    ok: false,
    error: "busy",
    message: "the agent is working",
  });
  expect(await (await busy.route("harness", PICK, "GET")).json()).toEqual({
    counts: null,
    estimate: null,
    window: 1000,
    tooLarge: false,
    canCompact: true,
    background: [],
    permissionMode: "plan",
    empty: false,
    refused: "the agent is working",
  });
  const pi = switching(
    { ok: true, counts: COUNTS, estimate: 10 },
    {
      harness: "pi",
      profile: { name: "pi", command: "pi", args: [], env: {} },
    },
  );
  const plan = await (
    await pi.route("harness", { ...PICK, profile: "claude" }, "GET")
  ).json();
  expect(plan).toMatchObject({ canCompact: false, tooLarge: false });
});

test("POST harness switches under the page's ID, and passes a refusal on", async () => {
  const { calls, route } = switching({ ok: true });
  const id = crypto.randomUUID();
  const res = await route("harness", { ...PICK, conversation: "c1", id });
  expect(await res.json()).toEqual({ ok: true });
  expect(calls[0]?.request).toMatchObject({ ...TO_WORK, id: `${id} harness` });
  expect(calls[0]?.request).not.toHaveProperty("preview");

  const moved = switching({
    ok: false,
    error: "conversation_changed",
    message: "the conversation is c2 now",
  });
  const old = await moved.route("harness", { ...PICK, conversation: "c1" });
  expect(old.status).toBe(409);
  expect(await old.json()).toEqual({ error: "the conversation is c2 now" });
});

test("Compact first sends /compact, and switches once the compaction's turn has ended", async () => {
  const { calls, route, store } = switching((request) =>
    request.type === "get" ? { ok: true, record: { seq: 4 } } : { ok: true },
  );
  const id = crypto.randomUUID();
  const body = { ...PICK, conversation: "c1", compact: true, id };
  expect(await (await route("harness", body)).json()).toEqual({
    ok: true,
    compacting: true,
  });
  expect(calls.map((c) => c.request.type)).toEqual([
    "harness",
    "get",
    "prompt",
  ]);
  expect(calls[0]?.request.preview).toBe(true);
  expect(calls[2]?.request).toMatchObject({
    id: `${id} prompt`,
    text: "/compact",
    mode: "queue",
  });
  const view = () => store.agent("local", "a1");
  expect(view()?.harnessSwitch).toEqual({
    profile: "claude-work",
    error: null,
  });
  // The page's resend answers as the first time, and another switch waits.
  expect(await (await route("harness", body)).json()).toEqual({
    ok: true,
    compacting: true,
  });
  const other = await route("harness", { ...PICK, conversation: "c1" });
  expect(other.status).toBe(409);
  expect(calls).toHaveLength(3);

  const seen = (fields: Partial<AgentRecord>) =>
    store.applySnapshot(
      "local",
      snapshot({
        harness: "claude",
        conversation: claude("c1"),
        ...fields,
      }),
    );
  // Its start, and a view that names the queued prompt, switch nothing.
  seen({ seq: 5, activity: "working" });
  seen({ seq: 6, queue: [{ id: "p", text: "x", images: [], held: false }] });
  expect(calls).toHaveLength(3);
  seen({ seq: 6 });
  await until(() => calls.length === 4, "the switch");
  expect(calls[3]?.request).toMatchObject({ ...TO_WORK, id: `${id} harness` });
  expect(calls[3]?.request.at).toBeNumber();
  expect(calls[3]?.request).not.toHaveProperty("preview");
  await until(() => view()?.harnessSwitch === null, "the switch's end");
});

test("a switch that fails after the compaction leaves its reason until cancel-switch", async () => {
  let switches = 0;
  const { route, store } = switching((request) => {
    if (request.type === "get") return { ok: true, record: { seq: 1 } };
    if (request.type !== "harness" || request.preview) return { ok: true };
    switches += 1;
    return { ok: false, error: "failed", message: "claude-work did not start" };
  });
  const body = { ...PICK, conversation: "c1", compact: true };
  expect((await route("harness", body)).status).toBe(200);
  store.applySnapshot(
    "local",
    snapshot({ harness: "claude", conversation: claude("c1"), seq: 3 }),
  );
  const view = () => store.agent("local", "a1");
  await until(() => !!view()?.harnessSwitch?.error, "the failed switch");
  expect(view()?.harnessSwitch).toEqual({
    profile: "claude-work",
    error: "claude-work did not start",
  });
  // A later view sends nothing more.
  store.applySnapshot(
    "local",
    snapshot({ harness: "claude", conversation: claude("c1"), seq: 5 }),
  );
  expect(switches).toBe(1);
  expect((await route("cancel-switch")).status).toBe(200);
  expect(view()?.harnessSwitch).toBeNull();
});

test("a stop, a dequeue of /compact, and a held /compact end the wait, and a refused /compact starts none", async () => {
  const id = "page";
  const body = { ...PICK, conversation: "c1", compact: true, id };
  const answers = (request: Record<string, unknown>): RunnerAnswer =>
    request.type === "get" ? { ok: true, record: { seq: 1 } } : { ok: true };
  const compacting = async () => {
    const found = switching(answers);
    expect((await found.route("harness", body)).status).toBe(200);
    const view = () => found.store.agent("local", "a1");
    expect(view()?.harnessSwitch?.error).toBeNull();
    return { ...found, view };
  };

  const stopped = await compacting();
  expect((await stopped.route("stop", {})).status).toBe(200);
  expect(stopped.view()?.harnessSwitch).toBeNull();

  const dequeued = await compacting();
  await dequeued.route("dequeue", { prompt: "other" });
  expect(dequeued.view()?.harnessSwitch).not.toBeNull();
  await dequeued.route("dequeue", { prompt: `${id} prompt` });
  expect(dequeued.view()?.harnessSwitch).toBeNull();

  const held = await compacting();
  const prompt = { id: `${id} prompt`, text: "/compact", images: [] };
  held.store.applySnapshot(
    "local",
    snapshot({
      harness: "claude",
      conversation: claude("c1"),
      seq: 3,
      queue: [{ ...prompt, held: true }],
    }),
  );
  expect(held.view()?.harnessSwitch).toEqual({
    profile: "claude-work",
    error: "the harness did not take /compact",
  });
  expect(held.calls.filter((c) => c.request.type === "harness")).toHaveLength(
    1,
  );

  const refused = switching((request) =>
    request.type === "prompt"
      ? { ok: false, error: "not_sent", message: "no" }
      : answers(request),
  );
  expect((await refused.route("harness", body)).status).toBe(409);
  expect(refused.store.agent("local", "a1")?.harnessSwitch).toBeNull();
});

test("Compact first holds the agent while it runs its checks and its prompt, and a stop then ends it", async () => {
  // The first /compact answers once the test says so.
  // Typed by a cast: TypeScript narrows a plain null to it for good.
  let taken = null as ((answer: RunnerAnswer) => void) | null;
  const { calls, route, store } = switching((request) => {
    if (request.type === "get") return { ok: true, record: { seq: 1 } };
    if (request.type !== "prompt" || taken) return { ok: true };
    return new Promise((resolve) => {
      taken = resolve;
    });
  });
  const body = { ...PICK, conversation: "c1", compact: true, id: "first" };
  const first = route("harness", body);
  await until(() => calls.some((c) => c.request.type === "prompt"), "/compact");
  // A second switch waits for the first, and the page's resend answers as the first.
  const second = await route("harness", { ...body, id: "second" });
  expect(second.status).toBe(409);
  expect(await (await route("harness", body)).json()).toEqual({
    ok: true,
    compacting: true,
  });
  expect((await route("stop", {})).status).toBe(200);
  taken?.({ ok: true });
  expect((await first).status).toBe(409);
  expect(store.agent("local", "a1")?.harnessSwitch).toBeNull();
  // The agent is free again.
  expect((await route("harness", { ...body, id: "third" })).status).toBe(200);
});

test("Compact first refuses a harness that cannot compact, and what the runner refuses", async () => {
  const pi = switching(
    { ok: true },
    {
      harness: "pi",
      profile: { name: "pi", command: "pi", args: [], env: {} },
    },
  );
  const body = {
    ...PICK,
    profile: "claude",
    conversation: "c1",
    compact: true,
  };
  expect((await pi.route("harness", body)).status).toBe(409);
  expect(pi.calls).toEqual([]);
  const busy = switching({ ok: false, error: "busy", message: "working" });
  const res = await busy.route("harness", { ...body, profile: "claude-work" });
  expect(res.status).toBe(409);
  expect(busy.calls.map((c) => c.request.type)).toEqual(["harness"]);
  expect(busy.store.agent("local", "a1")?.harnessSwitch).toBeNull();
});

test("Rewind and Edit refuse an entry of an earlier stint, and turn the page's offset into the newest stint's", async () => {
  const id = "c3c3c3c3-fa57-4377-b535-8ea04c945b40";
  const fixtures = join(import.meta.dir, "../conversation/fixtures");
  const text = await readFile(join(fixtures, "claude/edit.jsonl"), "utf8");
  const folder = join(configDir, "projects", "-chain");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${id}.jsonl`), text);
  // The stint before ran in Codex, and its own part is 1,000 bytes long.
  const codex = join(configDir, "codex.jsonl");
  await writeFile(codex, await readFile(join(fixtures, "chain/codex.jsonl")));
  const conversation: Conversation = {
    ...claude(id, configDir),
    marker: "hs-2a2a2a2a-0000-4000-8000-000000000002",
    earlier: [
      {
        conversation: {
          source: "ama:codex",
          agent: "codex",
          kind: "path",
          value: codex,
          configDir,
        },
        marker: null,
        start: 0,
        end: 1000,
        profile: "codex",
        model: "gpt-6.2-sol",
        switchedAt: 1,
      },
    ],
  };
  const at = Buffer.byteLength(text.split("\n")[0] ?? "") + 1;
  const { calls, route } = setup(
    { harness: "claude", conversation },
    { ok: true },
    new Map([[1000 + at, prompt(1000 + at, "u1")]]),
  );
  for (const action of ["rewind", "edit"]) {
    const res = await route(action, {
      session: id,
      at: 10,
      n: 0,
      text: "x",
      files: false,
    });
    expect(res?.status).toBe(409);
    expect((await (res as Response).json()).error).toStartWith(
      `that ${action === "edit" ? "entry" : "prompt"} ran in Codex · gpt-6.2-sol, before a harness switch`,
    );
  }
  expect(calls).toEqual([]);
  const res = await route("edit", {
    session: id,
    at: 1000 + at,
    n: 0,
    text: "Lime.",
  });
  expect(res?.status).toBe(200);
  const { session } = await (res as Response).json();
  expect(await readFile(join(folder, `${session}.jsonl`), "utf8")).toContain(
    '"text":"Lime."',
  );
  expect((await route("rewind", { at: 1000 + at, files: false }))?.status).toBe(
    200,
  );
  expect(calls.map((c) => c.request.type)).toEqual(["switch", "rewind"]);
});

// Merges (BRIEF.org, "Merges"): the target is a1, the source src.

/** A setup whose machine also lists the open agent src with a conversation. */
function mergeSetup(answer: Parameters<typeof setup>[1]) {
  // Both lines hold the prompts at 10 and 30, and src left a1 after the
  // first: so src's next turn starts at 30.
  const prompt = (at: number, text: string): Entry => ({
    kind: "prompt",
    text,
    absorbed: false,
    images: [],
    time: "2026-12-05T09:00:00.000Z",
    at,
    n: 0,
  });
  const set = setup({}, answer, new Map(), [], undefined, {
    entries: [prompt(10, "a"), prompt(30, "b")],
    before: null,
    end: 40,
  });
  const conversation: Conversation = {
    source: "ama:claude",
    agent: "claude",
    kind: "id",
    value: "s-1",
    configDir: "/c",
  };
  set.store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
    agents: [
      agentOf(record({ conversation: { ...conversation, value: "s-0" } })),
      agentOf(
        record({
          id: "src",
          name: "the try",
          harness: "claude",
          model: "opus",
          conversation,
          branch: { parent: "a1", turns: 1 },
        }),
      ),
      agentOf(record({ id: "stranger", conversation })),
    ],
  });
  return { ...set, conversation };
}

test("GET merge previews through the target's runner, and the draft asks the source", async () => {
  const plan = {
    ok: true,
    from: 0,
    upto: 99,
    blocks: [{ at: 5, kind: "reply", text: "Found it.", time: null }],
    turns: {
      prompts: 1,
      replies: 1,
      calls: 0,
      tokens: 6,
      tokensWithoutCalls: 6,
    },
    as: "history",
    context: null,
  };
  const { calls, route, conversation } = mergeSetup((request) =>
    request.type === "side" ? { ok: true, answer: "We found it." } : plan,
  );
  const res = await route("merge", { source: "src" }, "GET");
  const { ok: _, ...rest } = plan;
  expect(await res.json()).toEqual({
    source: {
      agent: "src",
      name: "the try",
      harness: "claude",
      model: "opus",
      closed: false,
    },
    ...rest,
  });
  expect(calls[0]).toMatchObject({
    id: "a1",
    request: {
      type: "merge",
      preview: true,
      way: "turns",
      from: 30,
      source: { agent: "src", conversation },
    },
  });
  const draft = await route("merge-draft", { source: "src" }, "GET");
  expect(await draft.json()).toEqual({ draft: "We found it.", by: "side" });
  // Another site's page asks no side question.
  const foreign = await route("merge-draft", { source: "src" }, "GET", {
    "sec-fetch-site": "cross-site",
  });
  expect(foreign.status).toBe(403);
  expect(calls[1]).toMatchObject({ id: "src", request: { type: "side" } });
  expect((await route("merge", { source: "nobody" }, "GET")).status).toBe(404);
  // An agent of another family is no source.
  expect((await route("merge", { source: "stranger" }, "GET")).status).toBe(
    404,
  );
  expect((await route("merge", { source: "a1" }, "GET")).status).toBe(400);
});

test("POST merge sends the way's body to the target, and closes the source when asked", async () => {
  const { calls, route } = mergeSetup((request) =>
    request.type === "merge"
      ? { ok: true, merge: "bm-1", as: "prompt", queued: { id: "x", rev: 3 } }
      : { ok: true },
  );
  const res = await route("merge", {
    source: "src",
    way: "blocks",
    blocks: [5],
    closeSource: true,
  });
  expect(await res.json()).toEqual({
    ok: true,
    merge: "bm-1",
    as: "prompt",
    queued: true,
    sourceClosed: true,
  });
  expect(calls.map((c) => [c.id, c.request.type])).toEqual([
    ["a1", "merge"],
    ["src", "close"],
  ]);
  expect(calls[0]?.request).toMatchObject({
    way: "blocks",
    blocks: [5],
    calls: true,
    from: 30,
  });
  expect((await route("merge", { source: "src", way: "message" })).status).toBe(
    400,
  );
  expect(calls).toHaveLength(2);
});

test("POST policy validates and forwards policy updates and clears to the runner", async () => {
  const { calls, route } = setup({});
  const res = await route("policy", {
    policy: {
      allowPrompt: ["lead-1"],
      promptCooldown: "30m",
      allowSteer: false,
      maxWaits: 1,
    },
  });
  expect(res?.status).toBe(200);
  expect(calls[0]?.request).toMatchObject({
    type: "policy",
    policy: {
      allowPrompt: ["lead-1"],
      promptCooldown: 1_800_000,
      allowSteer: false,
      maxWaits: 1,
    },
  });

  const cleared = await route("policy", { clear: true });
  expect(cleared?.status).toBe(200);
  expect(calls[1]?.request).toMatchObject({ type: "policy", clear: true });

  const bad = await route("policy", { policy: { promptCooldown: "bogus" } });
  expect(bad?.status).toBe(400);
  expect(calls).toHaveLength(2);
});
