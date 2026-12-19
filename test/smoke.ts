// Smoke test against fake agents as real units. Run it with `just smoke`.
//
// It starts a session of fake agents (test/fake-session.ts) and runs the
// dashboard against it. It checks that a new workspace, a new agent, and an
// agent's status change reach the SSE stream, and that a prompt with an
// image and a file, a read, and an unread reach the agent through the
// dashboard's HTTP API. The test stops only the units of its own session.
//
// It also runs the CLI against the dashboard: GET /api/agents, and a
// refresh that waits for its summary. An org note that POST /api/org/notes
// writes, its change by hand, and a change of notes-dir reach the SSE
// stream, and a note that an agent adds with `ama notes add --here` on the
// files of the folder that the dashboard named to the machine shows for the
// agent's conversation. Then it closes agents through the dashboard
// and finds them in GET /api/closed and in `ama closed`. `ama search` finds
// a closed agent's and an outside session's text through GET /api/search
// and the machine's own `ama agent search`, in a home folder of the test's.
//
// A harness switch moves a fake agent to another fake profile through the
// HTTP API, after its GET named the refusal while a turn ran, and the live
// stream then reads the conversation that the next harness got.
//
// Last, it follows a fake agent on its conversation page's live stream,
// and finds the question that the agent waits on while blocked. The fake
// agent names a Claude transcript that the test writes into a config folder
// in the session's temp dir. Then it starts agents through the dashboard:
// one in a new workspace, placed after another one or at the end, and one
// in a workspace that has agents.
//
// A fake agent writes each prompt that it gets into its runner's log as
// "got: <text>". The test sets its status with session.reportAgent.

import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { machineNotes } from "../src/notes/machine.ts";
import { claudeTranscript } from "../src/runner/fixtures/switch.ts";
import type { LiveMessage, OlderPage } from "../src/server/conversation.ts";
import { testMcpBackend } from "../src/server/fixtures/mcp.ts";
import type { SwitchPlan } from "../src/server/harness.ts";
import { startDashboard } from "../src/server/server.ts";
import type { AgentView, Change, WorkspaceView } from "../src/server/state.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type {
  OrgChangeAnswer,
  OrgHead,
  OrgNotesJson,
} from "../src/view/org.ts";
import type { SearchAnswerJson } from "../src/view/search.ts";
import type { AgentsJson } from "../src/view/view.ts";
import { fakeConfigProfile, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("smoke");
const STATE_DIR = join(session.dir, "state");
const CONFIG_FILE = join(session.dir, "config.yaml");
/** The config folder of the fake agents' Claude transcripts. */
const CLAUDE_DIR = join(session.dir, "claude");
const TRANSCRIPT_DIR = join(CLAUDE_DIR, "projects", `-tmp-${session.name}`);
/** The machine's name in the API and the CLI. */
const MACHINE = session.target.label;

// The page's view of the test session, built from the SSE stream alone.
const seen = {
  workspaces: [] as WorkspaceView[],
  agents: new Map<string, AgentView>(),
  /** The tied org notes. */
  org: [] as OrgHead[],
};
function apply(change: Change) {
  if (change.type === "state") {
    const target = change.state.targets[0];
    seen.workspaces = target?.workspaces ?? [];
    seen.agents = new Map(target?.agents.map((a) => [a.record.id, a]));
  } else if (change.type === "target") {
    seen.workspaces = change.target.workspaces;
  } else if (change.type === "agents") {
    for (const a of change.upsert) seen.agents.set(a.record.id, a);
    for (const paneId of change.remove) seen.agents.delete(paneId);
  } else if (change.type === "org") {
    const kept = change.full
      ? []
      : seen.org.filter((h) => !change.files.includes(h.file));
    seen.org = [...kept, ...change.heads];
  }
}

let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
const sse = new AbortController();
const paneId = "smoke";
let otherWorkspace = "";

beforeAll(async () => {
  await session.start();
  // The profile that the dashboard starts runs the fake harness.
  await Bun.write(CONFIG_FILE, `profiles:\n  pi: ${fakeConfigProfile()}\n`);
  // The agent of the first tests. Its conversation names a transcript that
  // the summary reads.
  await session.workspace("smoke", "smoke", "/tmp");
  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  await Bun.write(
    join(TRANSCRIPT_DIR, "smoke-1.jsonl"),
    `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "Echo the lines you get." } })}\n`,
  );
  await session.agent(paneId, "smoke", {
    name: "smoke worker",
    folder: "/tmp",
    continue: "smoke-1",
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });

  dashboard = await startDashboard({
    targets: [session.target],
    port: 0,
    concurrency: 2,
    stateDir: STATE_DIR,
    configFile: CONFIG_FILE,
    pollMs: 100,
    mcp: testMcpBackend(join(STATE_DIR, "mcp-home")),
  });
  const response = await fetch(new URL("api/events", dashboard.url), {
    signal: sse.signal,
  });
  if (!response.body) throw new Error("no SSE body");
  readEvents<Change>(response.body, apply);
  await waitFor(
    () => seen.workspaces.some((w) => w.label === "smoke"),
    "the first state",
  );
}, 30_000);

/** Passes the data and the ID of each SSE event without a name on, until the stream ends. */
async function readEvents<T>(
  body: ReadableStream<Uint8Array>,
  onEvent: (data: T, id: string | undefined) => void,
) {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      for (
        let end = buffer.indexOf("\n\n");
        end >= 0;
        end = buffer.indexOf("\n\n")
      ) {
        const lines = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const field = (name: string) =>
          lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
        // A named event, such as "code", is no message, as
        // for the pages (src/page/stream.ts).
        const data = field("data");
        if (data && !field("event")) onEvent(JSON.parse(data), field("id"));
      }
    }
  } catch {
    // The test aborted the stream.
  }
}

afterAll(async () => {
  rmSync(TRANSCRIPT_DIR, { recursive: true, force: true });
  sse.abort();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("a new workspace reaches the SSE stream", async () => {
  // A workspace shows with its first agent.
  otherWorkspace = await session.workspace("smoke-2", "smoke-2", "/tmp");
  await session.agent("other", otherWorkspace, { folder: "/tmp" });
  await waitFor(
    () => seen.workspaces.some((w) => w.label === "smoke-2"),
    "workspace smoke-2",
  );
}, 20_000);

test("a new agent and its status change reach the SSE stream", async () => {
  await waitFor(
    () => seen.agents.get(paneId)?.record.harness === "fake",
    "the new agent",
  );

  await session.reportAgent(paneId, "omp", "idle");
  await waitFor(
    () => seen.agents.get(paneId)?.record.status === "idle",
    "the reported state",
  );

  await session.reportAgent(paneId, "omp", "working");
  await waitFor(
    () => seen.agents.get(paneId)?.record.status === "working",
    "the status change",
  );
  expect(seen.agents.get(paneId)?.lastActivity).not.toBeNull();
}, 40_000);

test("a prompt with an image and a file pastes the path of the saved image, then the text with the file's path in it", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  // A 1×1 PNG.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const res = await fetch(new URL(`api/agents/local/${paneId}/prompt`, base), {
    method: "POST",
    headers: { Origin: base.origin, "Content-Type": "application/json" },
    // The agent works since the test before, so the prompt steers.
    body: JSON.stringify({
      id: crypto.randomUUID(),
      at: Date.now(),
      mode: "steer",
      text: "what is this? [File #1]",
      images: [`data:image/png;base64,${png.toString("base64")}`],
      files: [{ name: "my notes.txt", url: "data:text/plain;base64,bm90ZXM=" }],
    }),
  });
  expect(res.status).toBe(200);

  // The fake writes the text, with the file's path in its placeholder's
  // place, and the image's path, which the harness takes apart from it.
  let image = "";
  let file = "";
  await waitFor(async () => {
    const log = await session.log(paneId);
    image = /got image: (\/\S+\.png)/.exec(log)?.[1] ?? "";
    file = /got: .*what is this\?\s+(\/\S+my_notes\.txt)/.exec(log)?.[1] ?? "";
    return image !== "" && file !== "";
  }, "the image's path and the text with the file's path");
  expect(readFileSync(image)).toEqual(png);
  expect(file).toMatch(/\/my_notes\.txt$/);
  expect(readFileSync(file, "utf8")).toBe("notes");
  // Each attachment has a folder of its own.
  for (const path of [image, file]) rmSync(dirname(path), { recursive: true });
}, 30_000);

test("read and unread reach the runner through the HTTP API", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const post = (action: string, body = {}) =>
    fetch(new URL(`api/agents/local/${paneId}/${action}`, base), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const recordView = () => seen.agents.get(paneId)?.record;

  // A turn that ends while no page shows the agent stays unread.
  await session.ama(["agent", "stop", paneId]);
  await waitFor(() => recordView()?.unread === true, "an unread agent");
  const seq = recordView()?.seq;

  // The page names the turns that it showed.
  const turns = recordView()?.runner?.turns;
  expect((await post("read", { turns })).status).toBe(200);
  await waitFor(() => recordView()?.status === "idle", "a read agent");
  // A read changes no status count, so it ends no silence.
  expect(recordView()?.seq).toBe(seq);

  expect((await post("unread")).status).toBe(200);
  await waitFor(() => recordView()?.unread === true, "an agent marked unread");

  // The next tests start from a working agent, as the tests before left it.
  await session.reportAgent(paneId, "omp", "working");
  await waitFor(() => recordView()?.status === "working", "working");
}, 30_000);

test("a refresh summarizes the agent and its workspace with Codex", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  // The fake codex of the AI module's tests answers for both an agent and a
  // workspace, and logs its last call. The server passes on process.env.
  const log = join(STATE_DIR, "codex.log");
  mkdirSync(STATE_DIR, { recursive: true });
  process.env.PATH = `${join(import.meta.dir, "..", "src", "ai", "fixtures", "bin")}:${process.env.PATH}`;
  process.env.FAKE_CODEX_LOG = log;
  process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
    work: "Echo the lines it gets",
    status: "done",
    next: "Nothing.",
    links: [],
    line: "The smoke workspace echoes lines.",
  });
  // Nothing has called Codex before a refresh.
  expect(await Bun.file(log).exists()).toBe(false);

  const refresh = (body: object) =>
    fetch(new URL("api/refresh", base), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const res = await refresh({
    scope: "agent",
    machine: "local",
    agent_id: paneId,
  });
  expect(res.status).toBe(202);
  await waitFor(
    () =>
      seen.agents.get(paneId)?.summary?.summary.work ===
      "Echo the lines it gets",
    "the summary",
  );
  // The summary read the transcript and persisted in the agent's meta.json.
  expect(await Bun.file(log).text()).toContain("Echo the lines you get.");
  const metaFile = join(
    session.dir,
    "ama-state",
    "sessions",
    session.name,
    "agents",
    paneId,
    "meta.json",
  );
  const meta = await Bun.file(metaFile).json();
  expect(meta.summary?.summary.work).toBe("Echo the lines it gets");

  // The agent works: its summary is outdated.
  await session.reportAgent(paneId, "omp", "idle");
  await waitFor(
    () => seen.agents.get(paneId)?.outdated === true,
    "the outdated mark",
  );

  const workspace = seen.agents.get(paneId)?.record.workspaceId;
  await refresh({
    scope: "workspace",
    machine: "local",
    workspace_id: workspace,
  });
  await waitFor(
    () =>
      seen.workspaces.find((w) => w.id === workspace)?.line?.line ===
      "The smoke workspace echoes lines.",
    "the workspace line",
  );
}, 40_000);

/** Runs the CLI against the dashboard. */
async function cli(...args: string[]) {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const proc = Bun.spawn(
    ["bun", join(import.meta.dir, "..", "src", "main.ts"), ...args],
    {
      env: { ...process.env, AMA_URL: base.origin },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

test("the CLI and GET /api/agents show the agent, and a refresh waits for its summary", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  // The earlier test put the fake codex on PATH; give it a new answer.
  process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
    work: "Echo lines, again",
    status: "needs_you",
    next: "Say what to echo.",
    links: [],
    line: "The smoke workspace waits.",
  });
  const id = `${MACHINE}:${paneId}`;

  const refreshed = await cli(
    "refresh",
    "--agent",
    id,
    "--wait",
    "--format",
    "json",
  );
  expect([refreshed.code, refreshed.stderr]).toEqual([0, ""]);
  const view = JSON.parse(refreshed.stdout) as AgentsJson;
  const agent = view.groups.flatMap((g) => g.agents).find((a) => a.id === id);
  expect(agent?.work).toBe("Echo lines, again");
  expect(agent?.status).toBe("needs_you");
  expect(agent?.progress).toBeNull();

  const workspace = agent?.workspace ?? "";
  const res = await fetch(
    new URL(
      `api/agents?show=you&workspace=${encodeURIComponent(workspace)}`,
      base,
    ),
  );
  const filtered = (await res.json()) as AgentsJson;
  expect(filtered.groups.flatMap((g) => g.agents).map((a) => a.id)).toEqual([
    id,
  ]);

  const md = await cli("agents", "--workspace", workspace);
  expect(md.code).toBe(0);
  expect(md.stdout).toContain(`\`${id}\``);
  expect(md.stdout).toContain("Say what to echo.");

  const bad = await cli("agents", "--machine", "nowhere");
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain('no machine "nowhere"');
}, 40_000);

test("an org note that a route writes, and its change by hand, reach the SSE stream, as the notes of a new notes-dir do", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const res = await fetch(new URL("api/org/notes", base), {
    method: "POST",
    headers: { Origin: base.origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Smoke org note",
      text: "Does it echo?",
      todo: "TODO",
      tie: { source: `ama:${paneId}`, range: null, what: "reply at 14:12" },
    }),
  });
  const made = (await res.json()) as OrgChangeAnswer;
  expect([res.status, made.kind]).toEqual([200, "done"]);
  // The conversation's first note goes into inbox.org of the state folder.
  const [inbox] = made.files;
  expect(inbox?.path).toBe("inbox.org");
  const file = join(STATE_DIR, "notes", "inbox.org");
  expect(readFileSync(file, "utf8")).toBe(inbox?.text ?? "");
  // With the date of its making (D51).
  expect(inbox?.text).toMatch(
    /\n:CREATED: {2}\[\d{4}-\d\d-\d\d [A-Z][a-z]{2} \d\d:\d\d\]\n/,
  );
  const head = (title: string) => seen.org.find((h) => h.title === title);
  await waitFor(() => head("Smoke org note") !== undefined, "the org note");
  expect(head("Smoke org note")?.tie).toEqual({
    source: `ama:${MACHINE}:${paneId}`,
    range: null,
    from: "reply at 14:12 · smoke worker",
  });

  // A write by hand, as Emacs saves it.
  writeFileSync(
    file,
    (inbox?.text ?? "").replace("org note", "org note, by hand"),
  );
  await waitFor(
    () => head("Smoke org note, by hand") !== undefined,
    "the org note changed by hand",
  );
  expect(head("Smoke org note")).toBeUndefined();

  // Another notes-dir: the stream gets its notes in place of the others.
  const other = join(session.dir, "org-notes");
  mkdirSync(join(other, "projects"), { recursive: true });
  writeFileSync(
    join(other, "projects", "moved.org"),
    `* Moved\n:PROPERTIES:\n:AMA_SOURCE: ama:${MACHINE}:${paneId}\n:END:\n`,
  );
  const config = `profiles:\n  pi: ${fakeConfigProfile()}\n`;
  await Bun.write(CONFIG_FILE, `${config}notes-dir: ${other}\n`);
  await waitFor(
    () => seen.org.map((h) => h.title).join() === "Moved",
    "the notes of the new notes-dir",
  );
  await Bun.write(CONFIG_FILE, config);
  await waitFor(
    () => head("Smoke org note, by hand") !== undefined,
    "the notes of the state folder again",
  );
}, 30_000);

test("a fake agent adds a note with ama notes add --here, and the dashboard shows it for the conversation", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  // The dashboard named the notes folder to the machine at its connect, and
  // again after each change of notes-dir.
  await waitFor(async () => {
    const named = await machineNotes(process.env);
    return typeof named !== "string" && named.dir === join(STATE_DIR, "notes");
  }, "notes.json with the state folder's notes");
  const proc = Bun.spawn(
    [
      "bun",
      join(import.meta.dir, "..", "src", "main.ts"),
      "notes",
      "add",
      "--title",
      "Smoke agent note",
      "--here",
      "--body",
      "- [ ] check the echo",
    ],
    {
      env: { ...process.env, AMA_AGENT: paneId },
      cwd: session.dir,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect([code, stderr]).toEqual([0, ""]);
  const id = /^Made note (\S+) in agents\/\S+\/ama\.org:/.exec(stdout)?.[1];
  expect(id).toMatch(/^smoke-agent-note-/);
  await waitFor(
    () => seen.org.some((h) => h.title === "Smoke agent note"),
    "the agent's note on the SSE stream",
  );
  const res = await fetch(
    new URL(`api/org/notes?agent=${MACHINE}:${paneId}`, base),
  );
  const { notes } = (await res.json()) as OrgNotesJson;
  expect(
    notes
      .filter((n) => n.id === id)
      .map((n) => [n.title, n.text, n.tie, n.file.startsWith("agents/")]),
  ).toEqual([
    [
      "Smoke agent note",
      "Smoke agent note\n- [ ] check the echo",
      { source: `ama:${MACHINE}:${paneId}`, range: null, from: paneId },
      true,
    ],
  ]);
}, 30_000);

test("closed agents show in GET /api/closed and in the CLI", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  // The agent of the first tests closes through the dashboard, and the
  // other one through ama, as another dashboard would close it.
  const url = new URL(`api/agents/local/${paneId}/close`, base);
  const plan = await (await fetch(url)).json();
  const closed = await fetch(url, {
    method: "POST",
    headers: { Origin: base.origin, "Content-Type": "application/json" },
    body: JSON.stringify(plan),
  });
  expect(closed.status).toBe(200);
  await session.ama(["agent", "close", "other"]);
  await waitFor(
    () => !seen.agents.has(paneId) && !seen.agents.has("other"),
    "the closed agents to leave",
  );

  const closedJson = async () =>
    (await (
      await fetch(new URL("api/closed", base))
    ).json()) as ClosedAgentsJson;
  await waitFor(
    async () => (await closedJson()).entries.length === 2,
    "the closed entries",
  );
  const answer = await closedJson();
  expect(answer.machines).toEqual([MACHINE]);
  const byName = (name: string) => answer.entries.find((e) => e.name === name);
  // The entry keeps the summary, and its transcript makes a conversation.
  expect(byName("smoke worker")).toMatchObject({
    agent: "fake",
    reason: "closed on request",
    workspaceLabel: "smoke",
    work: "Echo lines, again",
    conversation: expect.stringContaining("/closed/"),
  });
  // A fake agent without a transcript has no conversation.
  expect(byName("other")).toMatchObject({
    agent: "fake",
    reason: "closed on request",
    workspaceLabel: "smoke-2",
    conversation: null,
  });

  const md = await cli("closed", "--search", "smoke-2");
  expect(md.code).toBe(0);
  expect(md.stdout).toContain("## Today");
  expect(md.stdout).toContain(`${MACHINE} · smoke-2 | fake, other`);
  expect(md.stdout).not.toContain("smoke worker");
  const json = await cli("closed", "--machine", MACHINE, "--format", "json");
  expect(JSON.parse(json.stdout)).toEqual(answer);
  await waitFor(
    async () =>
      (await Bun.file(join(STATE_DIR, "closed.json")).json()).length === 2,
    "closed.json",
  );
}, 30_000);

test("ama search finds a closed agent's and an outside session's matches through GET /api/search and each machine's ama agent search", async () => {
  // The machine's search reads the home folder of the dashboard's
  // environment, which the machine client passes on at each run: a home of
  // the test's own keeps it off Robert's transcripts.
  const home = join(session.dir, "home");
  const outsideId = crypto.randomUUID();
  const outsideFile = join(
    home,
    ".claude",
    "projects",
    "-tmp-demo",
    `${outsideId}.jsonl`,
  );
  mkdirSync(dirname(outsideFile), { recursive: true });
  const at = new Date().toISOString();
  const lines = [
    {
      type: "user",
      message: { role: "user", content: "Where do quokkas live?" },
      uuid: "u1",
      parentUuid: null,
      timestamp: at,
      cwd: "/tmp/demo",
      sessionId: outsideId,
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Quokkas live on Rottnest Island." }],
      },
      uuid: "a1",
      parentUuid: "u1",
      timestamp: at,
      sessionId: outsideId,
    },
  ];
  writeFileSync(
    outsideFile,
    lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
  );
  const realHome = process.env.HOME;
  process.env.HOME = home;
  try {
    // The closed "smoke worker" said "Echo the lines you get." in its own
    // config folder, which its record names.
    const json = await cli(
      "search",
      "quokka|lines you get",
      "--regex",
      "--format",
      "json",
    );
    expect(json.stderr).toBe("");
    expect(json.code).toBe(0);
    const answer = JSON.parse(json.stdout) as SearchAnswerJson;
    expect(answer.machines).toMatchObject([
      { id: "local", status: "ok", count: 2 },
    ]);
    const outside = answer.results.find((r) => r.state === "outside");
    expect(outside).toMatchObject({
      harness: "claude",
      cwd: "/tmp/demo",
      address: null,
      amaLink: null,
      resumeCommand: `cd '/tmp/demo' && claude --resume '${outsideId}'`,
    });
    expect(outside?.snippets.map((s) => s.text).join(" ")).toContain("quokkas");
    const closed = answer.results.find((r) => r.state === "closed");
    expect(closed).toMatchObject({
      agentId: paneId,
      name: "smoke worker",
      amaLink: `ama:${MACHINE}:${paneId}`,
    });
    const snippet = closed?.snippets[0];
    expect(snippet?.text).toContain("lines you get");
    expect(snippet?.amaLink).toStartWith(`ama:${MACHINE}:${paneId}#`);
    expect(snippet?.address).toMatch(/^\/closed\/.*#block=/);

    const md = await cli("search", "quokka", "--format", "md");
    expect(md.code).toBe(0);
    expect(md.stdout).toContain('Session search: "quokka"');
    expect(md.stdout).toContain(
      `Resume on ${MACHINE}: \`${outside?.resumeCommand}\``,
    );
    expect(md.stdout).not.toContain("smoke worker");
  } finally {
    process.env.HOME = realHome;
  }
}, 60_000);

test("the live stream sends the conversation, and a prompt reaches the agent", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const sessionId = crypto.randomUUID();
  const file = join(TRANSCRIPT_DIR, `${sessionId}.jsonl`);
  const line = (type: "user" | "assistant", text: string) =>
    `${JSON.stringify({ type, timestamp: new Date().toISOString(), message: { role: type, content: text } })}\n`;
  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  await Bun.write(
    file,
    line("user", "Echo what I type.") + line("assistant", "I will."),
  );
  await session.workspace("chat", "chat", "/tmp");
  const pane = await session.agent("chat", "chat", {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  // Until the harness runs, the record names the session as the start had it.
  await waitFor(
    () => seen.agents.get(pane)?.record.conversation?.agent === "claude",
    "the session",
  );

  const api = (action: string) =>
    new URL(`api/agents/local/${pane}/${action}`, base);
  const post = (action: string, body: object) =>
    fetch(api(action), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  // A transcript read can change the agent's last activity, so an update of
  // the agent may come between the messages that the test waits for.
  const live: { message: LiveMessage; id: string | undefined }[] = [];
  const find = (type: LiveMessage["type"]) =>
    live.find((m) => m.message.type === type);
  const res = await fetch(api("live"), { signal: sse.signal });
  if (!res.body) throw new Error("no live body");
  const ended = readEvents<LiveMessage>(res.body, (message, id) =>
    live.push({ message, id }),
  );

  await waitFor(() => find("page") !== undefined, "the page");
  expect(live[0]?.message).toMatchObject({
    type: "agent",
    agent: { record: { id: pane } },
  });
  expect(find("page")).toMatchObject({
    id: `${sessionId} ${statSync(file).size}`,
    message: {
      session: sessionId,
      page: {
        before: null,
        entries: [
          { kind: "prompt", text: "Echo what I type." },
          { kind: "reply", text: "I will." },
        ],
      },
    },
  });

  appendFileSync(file, line("assistant", "Done."));
  await waitFor(() => find("entries") !== undefined, "the new entry");
  expect(find("entries")).toMatchObject({
    id: expect.stringMatching(
      new RegExp(`^${sessionId} ${statSync(file).size} [0-9a-f]{16}$`),
    ),
    message: { entries: [{ kind: "reply", text: "Done." }] },
  });

  // The outline lists the conversation's prompts, up to the transcript's end.
  expect(await (await fetch(api("outline"))).json()).toEqual({
    prompts: [
      {
        at: 0,
        n: 0,
        who: "you",
        text: "Echo what I type.",
        time: expect.any(String),
      },
    ],
    end: statSync(file).size,
  });

  // A blocked agent's question reaches the stream and the API, and leaves
  // when the agent stops waiting.
  await session.prompt(pane, "ask choice");
  await waitFor(
    () => seen.agents.get(pane)?.question?.tool === "choice",
    "the question",
  );
  const view = (await (
    await fetch(new URL("api/agents?status=blocked", base))
  ).json()) as AgentsJson;
  const blocked = view.groups.flatMap((g) => g.agents);
  expect(blocked.map((a) => a.question?.questions[0]?.question)).toEqual([
    "Which color?",
  ]);
  await session.ama(["agent", "answer", pane, "1"]);
  await waitFor(
    () => seen.agents.get(pane)?.question === null,
    "the question to leave",
  );

  const prompt = { id: crypto.randomUUID(), at: Date.now(), text: "hello" };
  expect((await post("prompt", prompt)).status).toBe(200);
  await waitFor(
    async () => (await session.log(pane)).includes("got: hello"),
    "the prompt in the runner's log",
  );

  // Closing the agent ends the stream, and with it the transcript's follower.
  expect(
    (await post("close", await (await fetch(api("close"))).json())).status,
  ).toBe(200);
  await ended;
  expect(live.at(-1)?.message).toMatchObject({ type: "agent", agent: null });
}, 40_000);

test("a harness switch refuses while a turn runs, and moves a fake agent to another profile, whose live stream reads the next conversation", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  await Bun.write(
    CONFIG_FILE,
    `profiles:\n  pi: ${fakeConfigProfile()}\n  fake-b: ${fakeConfigProfile({ agent: "claude", configDir: join(session.dir, "claude-b") })}\n`,
  );
  await waitFor(
    () => Object.hasOwn(dashboard?.config.profiles ?? {}, "fake-b"),
    "the profile fake-b",
  );
  const sessionId = crypto.randomUUID();
  // Into the config folder CLAUDE_DIR, which the agent's conversation names.
  await claudeTranscript(session.dir, "claude", sessionId);
  await session.workspace("switch", "switch", "/tmp");
  const pane = await session.agent("switch", "switch", {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  await waitFor(
    () => seen.agents.get(pane)?.record.conversation?.value === sessionId,
    "the conversation",
  );
  const api = (action: string) =>
    new URL(`api/agents/local/${pane}/${action}`, base);
  const post = (action: string, body: object) =>
    fetch(api(action), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const plan = async () =>
    (await (
      await fetch(api("harness?profile=fake-b&model=quick&effort=high"))
    ).json()) as SwitchPlan;

  await session.prompt(pane, "work 60000");
  await waitFor(
    () => seen.agents.get(pane)?.record.status === "working",
    "the turn",
  );
  expect(await plan()).toMatchObject({
    counts: null,
    refused: "the agent is working",
  });
  expect(
    (await post("stop", { id: crypto.randomUUID(), at: Date.now() })).status,
  ).toBe(200);
  await waitFor(
    () => seen.agents.get(pane)?.record.status === "idle",
    "the stop",
  );
  expect(await plan()).toMatchObject({
    counts: { prompts: 1, replies: 1 },
    empty: false,
    refused: null,
  });

  const pick = { profile: "fake-b", model: "quick", effort: "high" };
  const res = await post("harness", { ...pick, conversation: sessionId });
  expect(await res.json()).toEqual({ ok: true });
  await waitFor(
    () => seen.agents.get(pane)?.record.runner.profile === "fake-b",
    "the switch",
  );
  const next = seen.agents.get(pane)?.record.conversation?.value;
  expect(next).not.toBe(sessionId);

  const stream = new AbortController();
  const live: LiveMessage[] = [];
  const opened = await fetch(api("live"), { signal: stream.signal });
  if (!opened.body) throw new Error("no live body");
  void readEvents<LiveMessage>(opened.body, (message) => live.push(message));
  await waitFor(() => live.some((m) => m.type === "page"), "the page");
  stream.abort();
  const message = live.find((m) => m.type === "page");
  expect(message).toMatchObject({ session: next });
  const page = message?.type === "page" ? message.page : null;
  // The newest stint starts at the switch's divider, and names both stints.
  expect(page?.entries.map((e) => e.kind)).toEqual(["divider"]);
  expect(page?.entries[0]).toMatchObject({
    label: expect.stringMatching(/^Switched from /),
  });
  expect(page?.stints?.map((s) => s.model)).toEqual([null, "quick"]);
  // The first stint's prompt and reply come as the older page.
  const older = (await (
    await fetch(api(`conversation?before=${page?.before}`))
  ).json()) as OlderPage;
  expect(older.entries).toMatchObject([
    { kind: "prompt", text: "Name a color." },
    { kind: "reply", text: "Teal." },
  ]);
  expect(older.before).toBeNull();
}, 40_000);

test("the dashboard starts an agent in a new workspace, after another one or at the end, and in a new tab", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const post = (path: string, body: object) =>
    fetch(new URL(`api/workspaces/local${path}`, base), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const place = (id: string) =>
    seen.workspaces.find((w) => w.id === id)?.number;
  // The page makes the IDs of the agent and of its new workspace.
  const start = async (id: string, after: string | null) => {
    const res = await post("", {
      profile: "pi",
      id,
      workspaceId: `${id}-workspace`,
      folder: session.dir,
      after,
    });
    expect(res.status).toBe(200);
    const started = (await res.json()) as {
      workspace: string;
      agentId: string;
    };
    await waitFor(
      () => seen.agents.get(started.agentId)?.record.harness === "fake",
      "the started agent",
    );
    expect(seen.agents.get(started.agentId)?.record.cwd).toBe(session.dir);
    return started;
  };

  // The earlier tests closed their agents, so two workspaces start at the
  // end, and then one goes right after the first of them.
  const first = await start("first", null);
  const end = await start("end", null);
  await waitFor(
    () => place(end.workspace) === seen.workspaces.length,
    "the place at the end",
  );
  const second = await start("second", first.workspace);
  await waitFor(
    () => place(second.workspace) === (place(first.workspace) ?? 0) + 1,
    "the place after the first",
  );

  const tab = await post(`/${second.workspace}/agents`, {
    profile: "pi",
    id: "tab",
    folder: "~",
  });
  expect(tab.status).toBe(200);
  const { agentId: pane } = (await tab.json()) as { agentId: string };
  await waitFor(
    () => seen.agents.get(pane)?.record.harness === "fake",
    "the agent in the new tab",
  );
  const agent = seen.agents.get(pane)?.record;
  expect(agent?.workspaceId).toBe(second.workspace);
  expect(pane).not.toBe(second.agentId);

  const missing = await post("", {
    profile: "pi",
    id: "missing",
    workspaceId: "missing-workspace",
    folder: join(session.dir, "missing"),
    after: null,
  });
  expect(missing.status).toBe(400);
}, 60_000);

test("the dashboard starts a meta agent in a worktree at the head of the repo's branch live", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const startMeta = (id: string, profile?: string) =>
    fetch(new URL("api/meta-agents", base), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        workspaceId: `${id}-workspace`,
        ...(profile !== undefined && { profile }),
      }),
    });
  const configure = async (repo: string) => {
    await Bun.write(
      CONFIG_FILE,
      `meta-repo: ${repo}\nprofiles:\n  pi: ${fakeConfigProfile()}\n  meta: ${fakeConfigProfile()}\n  meta-other: ${fakeConfigProfile()}\n`,
    );
    await waitFor(
      () => dashboard?.store.getConfig().metaRepo === repo,
      "the config with the repo",
    );
  };
  // Scratch repos, with git's settings of their own.
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "smoke",
    GIT_AUTHOR_EMAIL: "smoke@check",
    GIT_COMMITTER_NAME: "smoke",
    GIT_COMMITTER_EMAIL: "smoke@check",
  };
  const git = (dir: string, ...args: string[]) =>
    Bun.$`git -C ${dir} ${args}`.env(gitEnv).quiet().text();
  const newRepo = async (name: string) => {
    const repo = join(session.dir, name);
    mkdirSync(repo);
    await git(repo, "init", "--quiet", "--initial-branch=main");
    await git(repo, "commit", "--quiet", "--allow-empty", "-m", "first");
    return repo;
  };

  const none = await startMeta("meta-none");
  expect(none.status).toBe(400);
  expect(await none.text()).toContain("names no meta-repo");

  const bare = await newRepo("no-live");
  await configure(bare);
  const refused = await startMeta("meta-refused");
  expect(refused.status).toBe(502);
  expect(await refused.text()).toContain("no branch live");

  const repo = await newRepo("app");
  await git(repo, "branch", "live");
  await git(repo, "commit", "--quiet", "--allow-empty", "-m", "on main only");
  await configure(repo);
  const res = await startMeta("meta1");
  expect(res.status).toBe(200);
  const {
    workspace,
    agentId: pane,
    conversation,
  } = (await res.json()) as {
    workspace: string;
    agentId: string;
    conversation: string | null;
  };
  // The answer waits until the store lists the agent, so every page opens
  // its conversation from it.
  expect(conversation).toBe(`/agents/local/${pane}`);
  const folder = `${repo}.meta-meta1`;
  await waitFor(
    () => seen.agents.get(pane)?.record.cwd === folder,
    "the meta agent in its worktree",
  );
  expect(seen.agents.get(pane)?.record.workspaceId).toBe(workspace);
  expect(seen.workspaces.find((w) => w.id === workspace)?.label).toBe(
    "ama meta",
  );
  expect(seen.agents.get(pane)?.record.name).toBe("meta 1");
  expect((await git(folder, "rev-parse", "HEAD")).trim()).toBe(
    (await git(repo, "rev-parse", "live")).trim(),
  );
  expect((await git(folder, "branch", "--show-current")).trim()).toBe(
    "meta-meta1",
  );
  // A start sent again starts no second agent.
  const again = await startMeta("meta1");
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({
    workspace,
    agentId: pane,
    conversation,
  });
  expect(
    [...seen.agents.values()].filter((a) => a.record.cwd === folder),
  ).toHaveLength(1);
  // Non-meta and unknown profiles are refused.
  const badProfile = await startMeta("meta-bad", "pi");
  expect(badProfile.status).toBe(400);
  expect(await badProfile.text()).toContain("meta profile");
  // The next meta agent joins the workspace, with the next number and picked profile.
  const next = await startMeta("meta2", "meta-other");
  expect(next.status).toBe(200);
  const started = (await next.json()) as { workspace: string; agentId: string };
  expect(started.workspace).toBe(workspace);
  await waitFor(
    () => seen.agents.get(started.agentId)?.record.name === "meta 2",
    "the meta agent meta 2",
  );
  expect(seen.agents.get(started.agentId)?.record.runner.profile).toBe(
    "meta-other",
  );
}, 60_000);

test("the dashboard starts a scratch agent in a folder of its own, and deletes the folder when it closes on request", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const scratch = join(session.dir, "scratch");
  await Bun.write(
    CONFIG_FILE,
    `scratch-dir: ${scratch}\nprofiles:\n  pi: ${fakeConfigProfile()}\n`,
  );
  await waitFor(
    () => dashboard?.store.getConfig().scratchDir === scratch,
    "the config with the scratch folder",
  );
  const startScratch = (id: string, profile = "pi") =>
    fetch(new URL("api/scratch-agents", base), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ id, workspaceId: `${id}-workspace`, profile }),
    });
  expect((await startScratch("scratch-none", "none")).status).toBe(400);

  const res = await startScratch("scratch1");
  expect(res.status).toBe(200);
  const { workspace, conversation } = (await res.json()) as {
    workspace: string;
    conversation: string | null;
  };
  expect(conversation).toBe(`/agents/local/scratch1`);
  const folder = join(scratch, "scratch1");
  expect(existsSync(folder)).toBe(true);
  await waitFor(
    () => seen.agents.get("scratch1")?.record.cwd === folder,
    "the scratch agent in its folder",
  );
  const agent = seen.agents.get("scratch1");
  expect(agent?.record.name).toBe("scratch 1");
  expect(agent?.ruleLabels).toContain("scratch");
  expect(seen.workspaces.find((w) => w.id === workspace)?.label).toBe(
    "*scratch*",
  );
  // The next one joins the workspace, with the next number.
  const next = (await (await startScratch("scratch2")).json()) as {
    workspace: string;
  };
  expect(next.workspace).toBe(workspace);
  await waitFor(
    () => seen.agents.get("scratch2")?.record.name === "scratch 2",
    "the scratch agent scratch 2",
  );

  // A close on request deletes the folder, with what the agent left in it.
  writeFileSync(join(folder, "notes.txt"), "a throwaway\n");
  await session.ama(["agent", "close", "scratch1"]);
  await waitFor(() => !existsSync(folder), "the scratch folder gone");
  expect(existsSync(join(scratch, "scratch2"))).toBe(true);
  await session.ama(["agent", "close", "scratch2"]);
  await waitFor(
    () => !existsSync(join(scratch, "scratch2")),
    "the second scratch folder gone",
  );
}, 60_000);

test("the dashboard starts one Clippy, which the view leaves out until a promote", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  await Bun.write(
    CONFIG_FILE,
    `clippy-profile: pi\nprofiles:\n  pi: ${fakeConfigProfile()}\n`,
  );
  await waitFor(
    () => dashboard?.store.getConfig().clippyProfile === "pi",
    "the config with Clippy's profile",
  );
  const post = (path: string) =>
    fetch(new URL(path, base), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: "{}",
    });
  type Started = { agentId: string; conversation: string | null };
  const listed = async () =>
    (
      (await (await fetch(new URL("api/agents", base))).json()) as AgentsJson
    ).groups
      .flatMap((g) => g.agents)
      .map((a) => a.agentId);

  // Two starts at once start one Clippy, and so does a start while it runs.
  const [a, b] = await Promise.all([post("api/clippy"), post("api/clippy")]);
  expect([a.status, b.status]).toEqual([200, 200]);
  const first = (await a.json()) as Started;
  expect(((await b.json()) as Started).agentId).toBe(first.agentId);
  expect(first.conversation).toBe(`/agents/${MACHINE}/${first.agentId}`);
  expect(((await (await post("api/clippy")).json()) as Started).agentId).toBe(
    first.agentId,
  );
  const folder = join(STATE_DIR, "clippy");
  expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toContain("# Clippy");
  expect(readFileSync(join(folder, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
  await waitFor(() => seen.agents.has(first.agentId), "Clippy in the state");
  expect(seen.agents.get(first.agentId)?.record.cwd).toBe(folder);
  expect(await listed()).not.toContain(first.agentId);

  // A promote makes Clippy an ordinary agent, and the next start a new Clippy.
  expect((await post("api/clippy/promote")).status).toBe(200);
  expect(await listed()).toContain(first.agentId);
  expect((await post("api/clippy/promote")).status).toBe(409);
  const next = (await (await post("api/clippy")).json()) as Started;
  expect(next.agentId).not.toBe(first.agentId);
  expect(await listed()).not.toContain(next.agentId);
}, 60_000);

test("ama watch tells a request once, waits for a background task, and ends once the group finished", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  await session.workspace("watch", "watch", "/tmp");
  await session.agent("bg", "watch", { name: "background" });
  await session.agent("asks", "watch", { name: "asker" });
  await session.prompt("bg", "background 3000");
  await session.prompt("asks", "ask choice");
  await waitFor(
    () => seen.agents.get("asks")?.record.status === "blocked",
    "the request",
  );

  const watch = Bun.spawn(
    [
      "bun",
      join(import.meta.dir, "..", "src", "main.ts"),
      "watch",
      `${MACHINE}:bg`,
      `${MACHINE}:asks`,
    ],
    {
      env: { ...process.env, AMA_URL: base.origin },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  // Each line as it comes, as a background monitor reads them.
  const lines: string[] = [];
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of watch.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      lines.push(...parts);
    }
  })();
  await waitFor(
    () => lines.some((l) => l.startsWith("Needs you:")),
    "the request's line",
  );
  // The background task still runs, so the agent bg has not finished.
  expect(lines.some((l) => l.startsWith("Finished: [background]"))).toBe(false);
  await Bun.sleep(4000);
  await session.ama(["agent", "answer", "asks", "1"]);
  const code = await watch.exited;
  await reading;
  expect([code, await new Response(watch.stderr).text()]).toEqual([0, ""]);
  const link = (name: string, id: string) => `[${name}](ama:${MACHINE}:${id})`;
  expect(lines.filter((l) => l.startsWith("Needs you:"))).toEqual([
    `Needs you: ${link("asker", "asks")} asks: Which color? (Red / Blue)`,
  ]);
  expect(lines.at(-1)).toBe(
    `Done: all 2 watched agents ended: ${link("background", "bg")} finished, ${link("asker", "asks")} finished.`,
  );
}, 60_000);
