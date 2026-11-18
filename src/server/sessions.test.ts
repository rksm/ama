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
import type { HerdrAgent, Target } from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import {
  answerSessions,
  claudeProject,
  claudeSessions,
  codexSessions,
  listSessions,
  resumeSession,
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

test("Claude names a folder's sessions folder by its letters and digits", () => {
  expect(claudeProject("/home/sample/projects/ai/herdr-dashboard")).toBe(
    "-home-sample-projects-ai-herdr-dashboard",
  );
  expect(claudeProject("/tmp/a.b_c d")).toBe("-tmp-a-b-c-d");
  expect(claudeProject(`/${"x".repeat(250)}`)).toBeNull();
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
  // Claude's own /resume list hides it (RUNTIME.org, Facts, E3).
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
const FAST = { poll: 1, settle: 1, done: 50 };

/** The screens of the live tests in docs/rewind.org. */
const screen = (name: string) =>
  readFileSync(
    join(import.meta.dir, "fixtures/screens", `${name}.ansi`),
    "utf8",
  );
const CLAUDE_BOX = screen("claude-box-cleared");
const CODEX_BOX = screen("codex-box-cleared");
const CLAUDE_TYPED = screen("claude-box-typed");

/**
 * Agents in workspace w1 of this machine, in /work/app. Each read of a pane
 * gives the next of `screens`, and then the last one. The fake Herdr lists
 * the resumed session once the server reported it, or for a Claude agent,
 * once the /resume reached it, as Claude's hook does, unless `hook` is off.
 */
function setup(
  agents: Partial<HerdrAgent>[],
  screens: string[] = [],
  sessions: Session[] = [
    { id: A, title: "Older", prompt: "Older work", updatedAt: 1 },
    { id: B, title: null, prompt: "Newer work", updatedAt: 2 },
  ],
  hook = true,
) {
  const herdr: HerdrAgent[] = agents.map((patch, i) => ({
    pane_id: `w1:p${i + 1}`,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: "idle",
    state_change_seq: 1,
    cwd: "/work/app",
    ...patch,
  })) as HerdrAgent[];
  const store = new Store(7, [local]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "alpha", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: herdr,
  });
  const listed: string[] = [];
  const list: SessionLister = async (program, target, cwd) => {
    listed.push(`${target.id} ${program} ${cwd}`);
    return sessions;
  };
  const calls: string[] = [];
  /** The session that the fake Herdr reports next, by pane. */
  const next = new Map<string, string>();
  let read = 0;
  const client = {
    async readPane(_target: Target, pane: string) {
      calls.push(`${pane} read`);
      return screens[Math.min(read++, screens.length - 1)] ?? "";
    },
    async promptAgent(_target: Target, pane: string, text: string) {
      calls.push(`${pane} ${text}`);
      const agent = herdr.find((a) => a.pane_id === pane);
      // Claude's hook reports the resumed session; Codex's does not.
      if (hook && agent?.agent === "claude")
        next.set(pane, text.replace("/resume ", ""));
    },
    async reportSession(
      _target: Target,
      pane: string,
      agent: string,
      session: string,
    ) {
      calls.push(`${pane} report ${agent} ${session}`);
      next.set(pane, session);
    },
    async snapshot() {
      return {
        agents: herdr.map((a) => {
          const value = next.get(a.pane_id);
          return value
            ? {
                ...a,
                agent_session: { agent: a.agent, kind: "id", value },
              }
            : a;
        }),
      };
    },
  } as unknown as ActionClient;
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
  const post = (pane: string, body: object) =>
    resumeSession(
      new Request("http://127.0.0.1/", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      server,
      { machine: "storm", pane },
      store,
      [local],
      client,
      list,
      FAST,
    );
  return { get, post, listed, calls };
}

const session = (value: string): Partial<HerdrAgent> => ({
  agent_session: { agent: "claude", kind: "id", value, source: "herdr:claude" },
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

test("Only Claude and Codex agents resume sessions", async () => {
  const { get, post, listed } = setup([{ agent: "pi" }]);
  expect((await get("w1:p1")).status).toBe(409);
  expect((await post("w1:p1", { session: A })).status).toBe(409);
  expect((await get("w1:p9")).status).toBe(404);
  expect(listed).toEqual([]);
});

test("A Claude resume types /resume and answers once Herdr reports the session", async () => {
  const { post, calls } = setup([session(B)], [CLAUDE_BOX]);
  const res = await post("w1:p1", { session: A });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ session: A });
  expect(calls).toEqual(["w1:p1 read", `w1:p1 /resume ${A}`]);
});

test("A Codex resume reports the session to Herdr once Codex shows its box", async () => {
  const thread = "01a1c520-8191-7aa0-a046-6a4794955ac8";
  const { post, calls } = setup(
    [{ agent: "codex" }],
    [CODEX_BOX],
    [{ id: thread, title: null, prompt: null, updatedAt: 1 }],
  );
  const res = await post("w1:p1", { session: thread });
  expect(res.status).toBe(200);
  expect(calls).toEqual([
    "w1:p1 read",
    `w1:p1 /resume ${thread}`,
    "w1:p1 read",
    `w1:p1 report codex ${thread}`,
  ]);
});

test("A Codex resume that finds no chat reports nothing", async () => {
  const thread = "01a1c520-8191-7aa0-a046-6a4794955ac8";
  const { post, calls } = setup(
    [{ agent: "codex" }],
    [CODEX_BOX, `■ No saved chat found matching '${thread}'.\n${CODEX_BOX}`],
    [{ id: thread, title: null, prompt: null, updatedAt: 1 }],
  );
  const res = await post("w1:p1", { session: thread });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("no saved chat");
  expect(calls.some((c) => c.includes("report"))).toBe(false);
});

test("A note from an earlier Codex resume does not fail the next one", async () => {
  const thread = "01a1c520-8191-7aa0-a046-6a4794955ac8";
  const old = `■ No saved chat found matching 'typo'.\n${CODEX_BOX}`;
  const { post, calls } = setup(
    [{ agent: "codex" }],
    [old],
    [{ id: thread, title: null, prompt: null, updatedAt: 1 }],
  );
  expect((await post("w1:p1", { session: thread })).status).toBe(200);
  expect(calls).toContain(`w1:p1 report codex ${thread}`);
});

test("A resume needs an idle agent, a listed session, and an empty prompt box", async () => {
  const { post, calls } = setup(
    [{ agent_status: "working" }, session(A), {}],
    [CLAUDE_TYPED],
  );
  expect((await post("w1:p1", { session: A })).status).toBe(409);
  expect((await post("w1:p2", { session: A })).status).toBe(409);
  expect((await post("w1:p3", { session: C })).status).toBe(400);
  expect((await post("w1:p3", { session: "a b" })).status).toBe(400);
  const held = await post("w1:p3", { session: A });
  expect(held.status).toBe(409);
  expect((await held.json()).error).toContain("holds text");
  expect(calls).toEqual(["w1:p3 read"]);
});

test("A resume that Herdr never reports answers 409", async () => {
  const { post } = setup([{}], [CLAUDE_BOX], undefined, false);
  const res = await post("w1:p1", { session: B });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("check the terminal");
});
