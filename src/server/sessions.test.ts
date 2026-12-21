import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { record } from "./fixtures/record.ts";
import type { MachineClient, Target } from "./machine.ts";
import { agentOf, type RecordView } from "./records.ts";
import {
  answerSessions,
  antigravitySessions,
  claudeSessions,
  codexSessions,
  listSessions,
  type Session,
  type SessionLister,
} from "./sessions.ts";
import { Store } from "./state.ts";

const A = "0a8c41da-08fe-4b45-84db-9002dcb22abc";
const B = "2871addb-7e5a-406f-ba66-466cdae8c770";
const C = "5e0c1a77-3f4e-4d39-9a51-0d7c1f0e2b11";

const prompt = (text: string) =>
  JSON.stringify({
    type: "user",
    message: { role: "user", content: text },
    timestamp: "2026-11-10T12:00:00Z",
  });

test("A Claude session takes its custom title over its AI title, and its first prompt", () => {
  const text = [
    `session ${A} 1794300000`,
    `head ${prompt("Fix the login page")}`,
    `head ${prompt("And the tests")}`,
    `tail ${JSON.stringify({ type: "ai-title", aiTitle: "Login page fix" })}`,
    `tail ${JSON.stringify({ type: "custom-title", customTitle: "Login" })}`,
    `tail ${JSON.stringify({ type: "ai-title", aiTitle: "Later title" })}`,
    `session ${B} 1794200000`,
    `tail {"type":"ai-title","aiTi`,
    `tail ${JSON.stringify({ type: "ai-title", aiTitle: "Only a title" })}`,
    // Bookkeeping alone is no conversation.
    `session ${C} 1794100000`,
    "session ../x 1794000000",
    `head ${prompt("Not a session ID")}`,
  ].join("\n");
  expect(claudeSessions(text)).toEqual([
    {
      id: A,
      title: "Login",
      prompt: "Fix the login page",
      updatedAt: 1794300000_000,
    },
    { id: B, title: "Only a title", prompt: null, updatedAt: 1794200000_000 },
  ]);
});

test("A conversation that a runner started through the Agent SDK is a session too", () => {
  // Claude's own /resume list hides it (BRIEF.org, "Claude Code and the Agent
  // SDK", E3).
  const text = readFileSync(
    join(import.meta.dir, "../runner/fixtures/claude/rewind-transcript.jsonl"),
    "utf8",
  );
  const users = text
    .split("\n")
    .filter((line) => line.includes('"type":"user"'))
    .slice(0, 3);
  expect(users[0]).toContain('"entrypoint":"sdk-ts"');
  const id = "e0ccf290-7f36-44b5-90ec-6e96ee26431b";
  expect(
    claudeSessions(
      [`session ${id} 1795000000`, ...users.map((u) => `head ${u}`)].join("\n"),
    ),
  ).toEqual([
    {
      id,
      title: null,
      prompt: "Remember the word ALPHA. Reply with ok only.",
      updatedAt: 1795000000000,
    },
  ]);
});

test("The list reads Claude's sessions folder of the agent's folder, newest first", async () => {
  const home = mkdtempSync(join(tmpdir(), "hd-sessions-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, ".claude/projects/-work-app");
  mkdirSync(join(folder, A, "subagents"), { recursive: true });
  const write = (id: string, lines: string[], seconds: number) => {
    const file = join(folder, `${id}.jsonl`);
    writeFileSync(file, `${lines.join("\n")}\n`);
    utimesSync(file, seconds, seconds);
  };
  write(
    A,
    [
      prompt("Older work"),
      JSON.stringify({ type: "ai-title", aiTitle: "Older" }),
    ],
    1794000000,
  );
  write(B, [prompt("Newer work")], 1794100000);
  write(C, [JSON.stringify({ type: "mode", mode: "default" })], 1794200000);
  // A subagent's transcript is no session.
  writeFileSync(join(folder, A, "subagents", "agent-x.jsonl"), prompt("Sub"));
  const machine: Target = {
    id: "m",
    label: "m",
    ssh: ["env", `HOME=${home}`],
  };
  const terminal = { command: "claude", args: [], env: {} };
  expect(await listSessions("claude", machine, "/work/app", terminal)).toEqual([
    { id: B, title: null, prompt: "Newer work", updatedAt: 1794100000_000 },
    { id: A, title: "Older", prompt: "Older work", updatedAt: 1794000000_000 },
  ]);
  expect(
    await listSessions("claude", machine, "/work/other", terminal),
  ).toEqual([]);
  // A profile with its own config folder lists the sessions there.
  const work = join(home, ".claude-work/projects/-work-app");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, `${C}.jsonl`), `${prompt("Work account")}\n`);
  utimesSync(join(work, `${C}.jsonl`), 1794300000, 1794300000);
  const profile = {
    ...terminal,
    env: { CLAUDE_CONFIG_DIR: join(home, ".claude-work") },
  };
  expect(await listSessions("claude", machine, "/work/app", profile)).toEqual([
    { id: C, title: null, prompt: "Work account", updatedAt: 1794300000_000 },
  ]);
});

test("Codex's threads become sessions, without subagents' threads", () => {
  expect(
    codexSessions([
      {
        id: "01a1c520-8191-7aa0-a046-6a4794955ac8",
        name: "Reply with apple",
        preview: "Reply with only the word apple.",
        updatedAt: 1794312000,
        parentThreadId: null,
      },
      { id: "01a1c521-4f0f-71f1-9d70-b52a4961f9eb", name: null, preview: "" },
      { id: "01a1c522-0000-7000-8000-000000000000", parentThreadId: "x" },
      { id: "no spaces allowed" },
    ]),
  ).toEqual([
    {
      id: "01a1c520-8191-7aa0-a046-6a4794955ac8",
      title: "Reply with apple",
      prompt: "Reply with only the word apple.",
      updatedAt: 1794312000_000,
    },
    {
      id: "01a1c521-4f0f-71f1-9d70-b52a4961f9eb",
      title: null,
      prompt: null,
      updatedAt: 0,
    },
  ]);
  expect(codexSessions(undefined)).toEqual([]);
});

// The routes

const local: Target = { id: "local", label: "storm", ssh: null };

/** Agents in workspace w1 of this machine, in /work/app. */
function setup(
  agents: Partial<RecordView>[],
  sessions: Session[] = [
    { id: A, title: "Older", prompt: "Older work", updatedAt: 1 },
    { id: B, title: null, prompt: "Newer work", updatedAt: 2 },
  ],
) {
  const records: RecordView[] = agents.map((patch, i) => ({
    id: `w1:p${i + 1}`,
    workspaceId: "w1",
    harness: "claude",
    status: "idle",
    seq: 1,
    cwd: "/work/app",
    unread: false,
    runner: agentOf(record({})).runner,
    ...patch,
  })) as RecordView[];
  const store = new Store([local]);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: records,
  });
  const listed: string[] = [];
  const list: SessionLister = async (program, target, cwd) => {
    listed.push(`${target.id} ${program} ${cwd}`);
    return sessions;
  };
  const server = { timeout() {} };
  const get = (pane: string) =>
    answerSessions(
      new Request("http://127.0.0.1/"),
      server,
      { machine: "storm", pane },
      store,
      [local],
      list,
    );
  return { get, listed };
}

const session = (value: string): Partial<RecordView> => ({
  conversation: { agent: "claude", kind: "id", value, source: "herdr:claude" },
});

test("GET sessions leaves out the agent's own session and marks one that another agent runs", async () => {
  const { get, listed } = setup([session(A), session(B)]);
  const res = await get("w1:p1");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    program: "claude",
    sessions: [
      {
        id: B,
        title: null,
        prompt: "Newer work",
        updatedAt: 2,
        running: true,
      },
    ],
  });
  expect(listed).toEqual(["local claude /work/app"]);
});

test("Only Claude, Codex, and Antigravity agents resume sessions", async () => {
  const { get, listed } = setup([{ harness: "pi" }]);
  expect((await get("w1:p1")).status).toBe(409);
  expect((await get("w1:p9")).status).toBe(404);
  expect(listed).toEqual([]);
});

test("Antigravity sessions filter to the agent's folder, sort newest first, and drop bad IDs", () => {
  expect(
    antigravitySessions(
      [
        {
          id: A,
          cwd: "/work/app/",
          title: "Older",
          updatedAt: 1_000,
        },
        {
          id: B,
          cwd: "/work/app",
          title: "Newer",
          updatedAt: 2_000,
        },
        {
          id: C,
          cwd: "/work/other",
          title: "Other folder",
          updatedAt: 3_000,
        },
        {
          id: "01a1c520-8191-7aa0-a046-6a4794955ac8",
          cwd: null,
          title: "",
          updatedAt: 1_500,
        },
        { id: "bad id", cwd: "/work/app", title: "Nope", updatedAt: 4_000 },
      ],
      "/work/app",
    ),
  ).toEqual([
    { id: B, title: "Newer", prompt: null, updatedAt: 2_000 },
    {
      id: "01a1c520-8191-7aa0-a046-6a4794955ac8",
      title: null,
      prompt: null,
      updatedAt: 1_500,
    },
    { id: A, title: "Older", prompt: null, updatedAt: 1_000 },
  ]);
  expect(antigravitySessions(undefined, "/work/app")).toEqual([]);
});

test("GET sessions asks an Antigravity agent's runner, filters own and other folders, and surfaces runner errors", async () => {
  const called: { id: string; request: Record<string, unknown> }[] = [];
  let reply: Record<string, unknown> = {
    ok: true,
    sessions: [
      { id: A, cwd: "/work/app", title: "Current", updatedAt: 3_000 },
      { id: B, cwd: "/work/app", title: "Other agent's", updatedAt: 2_000 },
      { id: C, cwd: "/work/app", title: "Edit copy", updatedAt: 1_000 },
      {
        id: "01a1c520-8191-7aa0-a046-6a4794955ac8",
        cwd: "/work/elsewhere",
        title: "Wrong folder",
        updatedAt: 4_000,
      },
    ],
  };
  const machine: MachineClient = {
    async call(id, request) {
      called.push({ id, request });
      return reply as { ok: boolean; [k: string]: unknown };
    },
    async run() {
      return "";
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const agyAgent = (id: string, value: string): RecordView =>
    ({
      id,
      workspaceId: "w1",
      harness: "antigravity",
      status: "idle",
      seq: 1,
      cwd: "/work/app",
      unread: false,
      conversation: {
        agent: "antigravity",
        kind: "id",
        value,
        source: "ama:antigravity",
        configDir: "/g/ama/a1",
      },
      runner: agentOf(record({ harness: "antigravity" })).runner,
    }) as RecordView;
  const store = new Store([local]);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: [agyAgent("a1", A), agyAgent("a2", B)],
  });
  const server = { timeout() {} };
  const machines = new Map([["local", machine]]);
  const get = (
    pane: string,
    map: Map<string, MachineClient> | undefined = machines,
  ) =>
    answerSessions(
      new Request("http://127.0.0.1/"),
      server,
      { machine: "storm", pane },
      store,
      [local],
      listSessions,
      map,
    );

  const res = await get("a1");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    program: "antigravity",
    sessions: [
      {
        id: B,
        title: "Other agent's",
        prompt: null,
        updatedAt: 2_000,
        running: true,
      },
      {
        id: C,
        title: "Edit copy",
        prompt: null,
        updatedAt: 1_000,
        running: false,
      },
    ],
  });
  expect(called).toEqual([{ id: "a1", request: { type: "sessions" } }]);

  // An older runner without the sessions request gets a restart hint.
  reply = {
    ok: false,
    error: "unknown_request",
    message: 'no request "sessions"',
  };
  const old = await get("a1");
  expect(old.status).toBe(502);
  expect((await old.json()).error).toContain("Restart the agent");

  // Missing machine client fails cleanly.
  const missing = await get("a1", undefined);
  expect(missing.status).toBe(502);
});
