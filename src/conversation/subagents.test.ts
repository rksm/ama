import { afterAll, beforeAll, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "./entries.ts";
import { type Agent, newestPage } from "./read.ts";
import { listSubagents, type Subagent } from "./subagents.ts";

// The fake home in fixtures/home holds a Claude, a Codex, and a Grok session
// with subagents. Pi sessions name their parent by its absolute path, so the
// Pi test writes its sessions to a temporary folder.

const home = join(import.meta.dir, "fixtures", "home");
// Stands in for ["ssh", …, "host"]: a machine whose home is fixtures/home.
const machine = ["env", `HOME=${home}`];

function agent(name: string, kind: string, value: string): Agent {
  return { conversation: { agent: name, kind, value } };
}

const bytes = (path: string) => statSync(join(home, path)).size;

/** Each subagent's prompts and replies, as the reader opens it. */
async function texts(parent: Agent, ssh: string[], id: string) {
  const page = await newestPage({ ...parent, subagent: id }, ssh);
  return page?.entries.flatMap((e: Entry) =>
    e.kind === "prompt" || e.kind === "reply" ? [e.text] : [],
  );
}

/** The list without the modification times, which depend on the checkout. */
function withoutTimes(list: Subagent[]) {
  for (const s of list) expect(s.lastWrite).toBeGreaterThan(0);
  return list.map(({ lastWrite: _, ...s }) => s);
}

test("claude: the subagents by their meta files, a nested one with its parent", async () => {
  const session = "55555555-5555-4555-8555-555555555555";
  const parent = agent("claude", "id", session);
  const dir = `.claude/projects/-tmp-demo/${session}/subagents`;
  const list = await listSubagents(parent, machine);
  // The meta file without a transcript is left out.
  expect(withoutTimes(list)).toEqual([
    {
      id: "areviewer-3333333333333333",
      label: "reviewer",
      description: "Review the dark mode",
      // The file's first line has no time.
      startedAt: Date.parse("2026-10-30T10:00:30.000Z"),
      bytes: bytes(`${dir}/agent-areviewer-3333333333333333.jsonl`),
      done: null,
      depth: 1,
      parent: null,
      call: null,
    },
    {
      id: "a1111111111111111",
      label: "Explore",
      description: "Find the settings page",
      startedAt: Date.parse("2026-10-30T10:01:00.000Z"),
      bytes: bytes(`${dir}/agent-a1111111111111111.jsonl`),
      done: true,
      depth: 1,
      parent: null,
      call: "toolu_explore",
    },
    {
      id: "a2222222222222222",
      label: "general-purpose",
      description: "Read the theme code",
      startedAt: Date.parse("2026-10-30T10:01:10.000Z"),
      bytes: bytes(`${dir}/agent-a2222222222222222.jsonl`),
      done: null,
      depth: 2,
      parent: "a1111111111111111",
      call: "toolu_nested",
    },
    {
      id: "a5555555555555555",
      label: "fork",
      description: "Check the colors",
      // Its prompt's time, not the time of the history it copied.
      startedAt: Date.parse("2026-10-30T10:01:20.100Z"),
      bytes: bytes(`${dir}/agent-a5555555555555555.jsonl`),
      done: null,
      depth: 2,
      parent: "a1111111111111111",
      call: "toolu_fork",
    },
  ]);
  expect(await texts(parent, machine, "a1111111111111111")).toEqual([
    "Find the settings page.",
    "It is in src/settings.ts.",
  ]);
  // A fork of a1 starts with a copy of a1's history, which it leaves out.
  expect(await texts(parent, machine, "a5555555555555555")).toEqual([
    "Your directive: Check the colors.",
    "The colors pass.",
  ]);
});

test("codex: the children that the agent started and whose rollout names it", async () => {
  const parent = agent("codex", "id", "66666666-6666-4666-8666-666666666666");
  const child = "77777777-7777-4777-8777-777777777777";
  const list = await listSubagents(parent, machine);
  expect(withoutTimes(list)).toEqual([
    {
      id: child,
      label: "Ada",
      description: "/root/settings",
      startedAt: Date.parse("2026-10-30T11:00:05.000Z"),
      bytes: bytes(
        `.codex/sessions/2026/10/30/rollout-2026-10-30T11-00-05-${child}.jsonl`,
      ),
      done: true,
      depth: 1,
      parent: null,
      call: "call_settings",
    },
  ]);
  // Without the parent's copied history.
  expect(await texts(parent, machine, child)).toEqual([
    "Find the settings page.",
    "It is in src/settings.ts.",
  ]);
  // A rollout that names another parent, and a child without a rollout.
  for (const other of [
    "88888888-8888-4888-8888-888888888888",
    "99999999-9999-4999-8999-999999999999",
  ]) {
    expect(
      await newestPage({ ...parent, subagent: other }, machine),
    ).toBeNull();
  }
});

test("grok: the children with a meta file and a session", async () => {
  const parent = agent("grok", "id", "01b00000-0000-7000-8000-000000000001");
  const child = "01b00000-0000-7000-8000-000000000002";
  const list = await listSubagents(parent, machine);
  // The meta folder without a session is left out.
  expect(withoutTimes(list)).toEqual([
    {
      id: child,
      label: "explore",
      description: "Find the settings page",
      startedAt: Date.parse("2026-10-30T12:00:02.123Z"),
      bytes: bytes(`.grok/sessions/%2Ftmp%2Fdemo/${child}/updates.jsonl`),
      done: true,
      depth: 1,
      parent: null,
      // The first tool call result that names the child, not a later one.
      call: "call-spawn-1",
    },
  ]);
  expect(await texts(parent, machine, child)).toEqual([
    "Find the settings page.",
    "It is in src/settings.ts.",
  ]);
});

test("codex: a child is done only while no message follows its last completed task", async () => {
  const home = await mkdtemp(join(tmpdir(), "herdr-dashboard-codex-"));
  const day = join(home, ".codex", "sessions", "2026", "10", "31");
  await mkdir(day, { recursive: true });
  const rollout = (id: string, lines: object[]) =>
    writeFile(
      join(day, `rollout-2026-10-31T09-00-00-${id}.jsonl`),
      lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
    );
  const child = (id: string, parent: string) =>
    rollout(id, [
      {
        timestamp: "2026-10-31T09:00:01.000Z",
        type: "session_meta",
        payload: { id, parent_thread_id: parent },
      },
    ]);
  const newer = (kind: string, id: string) => ({
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "SubAgentActivity",
        id: `call_${kind}`,
        kind,
        agent_thread_id: id,
      },
    },
  });
  const older = (kind: string, id: string) => ({
    type: "event_msg",
    payload: {
      type: "sub_agent_activity",
      event_id: `call_${kind}`,
      agent_thread_id: id,
      kind,
    },
  });

  const parent = "c0000000-0000-4000-8000-000000000000";
  const [again, asked, working] = [
    "c1000000-0000-4000-8000-000000000000",
    "c2000000-0000-4000-8000-000000000000",
    "c3000000-0000-4000-8000-000000000000",
  ];
  await rollout(parent, [
    { type: "session_meta", payload: { id: parent } },
    newer("started", again),
    newer("started", asked),
    newer("started", working),
    newer("interacted", working),
    newer("completed", again),
    newer("completed", asked),
    // More work for a child that completed its task.
    newer("interacted", again),
    newer("interacted", asked),
    newer("completed", again),
  ]);
  for (const id of [again, asked, working]) await child(id, parent);
  // An older rollout never records a completed task.
  const oldParent = "c4000000-0000-4000-8000-000000000000";
  const oldChild = "c5000000-0000-4000-8000-000000000000";
  await rollout(oldParent, [
    { type: "session_meta", payload: { id: oldParent } },
    older("started", oldChild),
    older("interacted", oldChild),
  ]);
  await child(oldChild, oldParent);

  const done = async (id: string) => {
    const list = await listSubagents(agent("codex", "id", id), [
      "env",
      `HOME=${home}`,
    ]);
    return Object.fromEntries(list.map((s) => [s.id, s.done]));
  };
  expect(await done(parent)).toEqual({
    [again]: true,
    [asked]: null, // the message may have started a task
    [working]: false,
  });
  expect(await done(oldParent)).toEqual({ [oldChild]: null });
  await rm(home, { recursive: true });
});

let pi: string;
beforeAll(async () => {
  pi = await mkdtemp(join(tmpdir(), "herdr-dashboard-pi-"));
});
afterAll(() => rm(pi, { recursive: true }));

test("pi: the sessions whose first line names the agent's session", async () => {
  const lines = (...values: object[]) =>
    values.map((v) => `${JSON.stringify(v)}\n`).join("");
  /** Writes a session file, named as Pi names it, and returns its path. */
  const session = async (folder: string, id: string, values: object[]) => {
    await mkdir(join(pi, folder), { recursive: true });
    const path = join(pi, folder, `2026-10-30T13-00-00-000Z_${id}.jsonl`);
    await writeFile(path, lines(...values));
    return path;
  };
  const header = (id: string, parentSession: string, minute: number) => ({
    type: "session",
    version: 3,
    id,
    timestamp: `2026-10-30T13:0${minute}:00.000Z`,
    cwd: "/tmp/demo",
    parentSession,
  });
  const prompt = (text: string) => ({
    type: "message",
    id: "m1",
    parentId: "i1",
    timestamp: "2026-10-30T13:05:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  });
  const info = (name: string) => ({
    type: "session_info",
    id: "i1",
    parentId: null,
    timestamp: "2026-10-30T13:00:00.000Z",
    name,
  });
  const agentResult = (call: string, agentId: string, description: string) => ({
    type: "message",
    id: call,
    parentId: null,
    timestamp: "2026-10-30T13:00:00.000Z",
    message: {
      role: "toolResult",
      toolCallId: call,
      toolName: "Agent",
      content: [{ type: "text", text: "Agent started in background." }],
      details: { description, subagentType: "general-purpose", agentId },
    },
  });

  const parent = await session("--tmp-demo--", "p", [
    { type: "session", version: 3, id: "p", cwd: "/tmp/demo" },
    agentResult("call_one", "c1c1c1c1-0000-4aa", "Find the settings page"),
    agentResult("call_two", "c2c2c2c2-0000-4bb", "Read the theme code"),
    {
      type: "custom",
      customType: "subagents:record",
      data: { id: "c1c1c1c1-0000-4aa", status: "completed", result: "Done." },
    },
  ]);
  const one = await session("--tmp-demo--", "one", [
    header("one", parent, 1),
    info("general-purpose#c1c1c1c1"),
    prompt("Find the settings page."),
  ]);
  // A child in the sessions folder of another cwd, still running.
  const two = await session("--tmp-other--", "two", [
    header("two", parent, 2),
    info("general-purpose#c2c2c2c2"),
  ]);
  // A child of another session.
  await session("--tmp-demo--", "three", [
    header("three", join(pi, "--tmp-demo--", "other.jsonl"), 3),
    info("general-purpose#c3c3c3c3"),
  ]);
  // Pi's /fork names its source as parentSession too, but it is no
  // subagent: no Agent call or record of the agent names it.
  await session("--tmp-demo--", "fork", [
    header("fork", parent, 4),
    info("dark mode, second try"),
    prompt("Add a dark mode."),
  ]);
  await session("--tmp-demo--", "clone", [
    header("clone", parent, 5),
    info("general-purpose#c5c5c5c5"),
  ]);

  const piAgent = agent("pi", "path", parent);
  const list = await listSubagents(piAgent, machine);
  expect(withoutTimes(list)).toEqual([
    {
      id: "one",
      label: "general-purpose",
      description: "Find the settings page",
      startedAt: Date.parse("2026-10-30T13:01:00.000Z"),
      bytes: statSync(one).size,
      done: true,
      depth: 1,
      parent: null,
      call: "call_one",
    },
    {
      id: "two",
      label: "general-purpose",
      description: "Read the theme code",
      startedAt: Date.parse("2026-10-30T13:02:00.000Z"),
      bytes: statSync(two).size,
      done: false,
      depth: 1,
      parent: null,
      call: "call_two",
    },
  ]);
  expect(await texts(piAgent, machine, "one")).toEqual([
    "Find the settings page.",
  ]);
  expect(
    await newestPage({ ...piAgent, subagent: "three" }, machine),
  ).toBeNull();
});

test("antigravity: subagents from invoke_subagent, verified by sender on line 1", async () => {
  const parentId = "62b864ba-0e74-4077-899d-e460e46a54ed";
  const childId = "57d2eeb1-c7df-4910-8dc8-75ac75b590a8";
  const parent = agent("antigravity", "id", parentId);
  const list = await listSubagents(parent, machine);
  expect(withoutTimes(list)).toEqual([
    {
      id: childId,
      label: "Note Reader",
      description:
        "Please read note.txt in the workspace and return the secret word found inside it.",
      startedAt: Date.parse("2026-11-26T13:38:59Z"),
      bytes: bytes(
        `.gemini/antigravity-cli/brain/${childId}/.system_generated/logs/transcript_full.jsonl`,
      ),
      done: true,
      depth: 1,
      parent: null,
      call: "28",
    },
  ]);
  expect(await texts(parent, machine, childId)).toEqual([
    "Please read note.txt in the workspace and return the secret word found inside it.",
    'I have read `note.txt` and reported the secret word ("sapphire") back to the caller.',
  ]);
  // The parent itself has no sender=<parent> on line 1, so it cannot be opened as a subagent.
  expect(
    await newestPage({ ...parent, subagent: parentId }, machine),
  ).toBeNull();
});

test("antigravity: per-agent data folder and subagent done states", async () => {
  const root = await mkdtemp(join(tmpdir(), "ama-agy-subagents-"));
  const dataDir = join(root, "ama", "agy-1");
  const writeSession = async (id: string, lines: object[]) => {
    const dir = join(dataDir, "brain", id, ".system_generated", "logs");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "transcript_full.jsonl"),
      lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
    );
  };
  const childLine0 = (parentId: string, created: string) => ({
    step_index: 0,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: created,
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${created} sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Do work.\n</SYSTEM_MESSAGE>`,
  });
  const parentId = "p0000000-0000-4000-8000-000000000000";
  const [running, asked, errored, killed, other] = [
    "c1000000-0000-4000-8000-000000000001",
    "c2000000-0000-4000-8000-000000000002",
    "c3000000-0000-4000-8000-000000000003",
    "c4000000-0000-4000-8000-000000000004",
    "c5000000-0000-4000-8000-000000000005",
  ];
  await writeSession(parentId, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-26T14:00:00Z",
      content: "<USER_REQUEST>\nStart children.\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { TypeName: "research", Role: "Running", Prompt: "Check A" },
        },
        {
          name: "invoke_subagent",
          args: { TypeName: "research", Role: "Asked", Prompt: "Check B" },
        },
        {
          name: "invoke_subagent",
          args: { TypeName: "research", Role: "Errored", Prompt: "Check C" },
        },
        {
          name: "invoke_subagent",
          args: { TypeName: "research", Role: "Killed", Prompt: "Check D" },
        },
      ],
    },
    ...[running, asked, errored, killed].map((id, i) => ({
      step_index: 2 + i,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: `Created At: x\nCreated the following subagent:\n{\n  "conversationId":  "${id}"\n}`,
    })),
    {
      step_index: 6,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T14:01:00Z sender=${asked} priority=MESSAGE_PRIORITY_HIGH content=Done B.\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 7,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "send_message",
          args: { Recipient: asked, Message: "One more thing" },
        },
        {
          name: "manage_subagents",
          args: { Action: "kill", ConversationIds: [killed] },
        },
      ],
    },
    {
      step_index: 10,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T14:02:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Errored (research) with id "${errored}" encountered an error and has either stopped or failed.\n</SYSTEM_MESSAGE>`,
    },
  ]);
  await writeSession(running, [childLine0(parentId, "2026-11-26T14:00:01Z")]);
  await writeSession(asked, [childLine0(parentId, "2026-11-26T14:00:02Z")]);
  await writeSession(errored, [childLine0(parentId, "2026-11-26T14:00:03Z")]);
  await writeSession(killed, [childLine0(parentId, "2026-11-26T14:00:04Z")]);
  // Child of another parent sits in the same brain/ folder and must be rejected.
  await writeSession(other, [
    childLine0("99999999-9999-4999-8999-999999999999", "2026-11-26T14:00:05Z"),
  ]);

  const parent: Agent = {
    conversation: {
      agent: "antigravity",
      kind: "id",
      value: parentId,
      configDir: dataDir,
    },
  };
  const list = await listSubagents(parent, null);
  expect(
    list.map((s) => ({
      id: s.id,
      label: s.label,
      call: s.call,
      done: s.done,
    })),
  ).toEqual([
    { id: running, label: "Running", call: "2", done: false },
    { id: asked, label: "Asked", call: "3", done: null },
    { id: errored, label: "Errored", call: "4", done: true },
    { id: killed, label: "Killed", call: "5", done: true },
  ]);
  expect(await newestPage({ ...parent, subagent: other }, null)).toBeNull();
  await rm(root, { recursive: true });
});

test("an agent without a transcript, or of an unknown format, has no subagents", async () => {
  for (const a of [
    agent("claude", "id", "00000000-0000-4000-8000-000000000000"),
    agent("vim", "id", "x"),
    { conversation: null },
  ]) {
    expect(await listSubagents(a, machine)).toEqual([]);
  }
});
