// Smoke test against fake agents as real units. Run it with `just smoke`.
//
// It starts a session of fake agents (test/fake-session.ts) and runs the
// dashboard against it. It checks that a new workspace, a new agent, and an
// agent's status change reach the SSE stream, and that a prompt with an
// image and a file, a read, and an unread reach the agent through the
// dashboard's HTTP API. The test stops only the units of its own session.
//
// It also runs the CLI against the dashboard: GET /api/agents, and a refresh
// that waits for its summary. Then it closes agents through the dashboard
// and finds them in GET /api/closed and in `herdr-dashboard closed`.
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
// test/skipped.ts names the checks that skip, and why.

import { afterAll, beforeAll, expect } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { LiveMessage } from "../src/server/conversation.ts";
import { startDashboard } from "../src/server/server.ts";
import type { AgentView, Change, WorkspaceView } from "../src/server/state.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";
import { fakeConfigProfile, fakeSession } from "./fake-session.ts";
import { waitFor } from "./session.ts";
import { test } from "./skipped.ts";

const session = fakeSession("smoke");
const { herdr } = session;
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
};
function apply(change: Change) {
  if (change.type === "state") {
    const target = change.state.targets[0];
    seen.workspaces = target?.workspaces ?? [];
    seen.agents = new Map(target?.agents.map((a) => [a.herdr.pane_id, a]));
  } else if (change.type === "target") {
    seen.workspaces = change.target.workspaces;
  } else if (change.type === "agents") {
    for (const a of change.upsert) seen.agents.set(a.herdr.pane_id, a);
    for (const paneId of change.remove) seen.agents.delete(paneId);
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
    staleDays: 7,
    concurrency: 2,
    stateDir: STATE_DIR,
    configFile: CONFIG_FILE,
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

/** Passes the data and the ID of each SSE event on, until the stream ends. */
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
        const data = field("data");
        if (data) onEvent(JSON.parse(data), field("id"));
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
    () => seen.agents.get(paneId)?.herdr.agent === "fake",
    "the new agent",
  );

  await session.reportAgent(paneId, "omp", "idle");
  await waitFor(
    () => seen.agents.get(paneId)?.herdr.agent_status === "idle",
    "the reported state",
  );

  await session.reportAgent(paneId, "omp", "working");
  await waitFor(
    () => seen.agents.get(paneId)?.herdr.agent_status === "working",
    "the status change",
  );
  expect(seen.agents.get(paneId)?.lastActivity).not.toBeNull();
}, 40_000);

test("prompt, keys, and focus reach the agent through the HTTP API", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const post = (action: string, body: object, origin = base.origin) =>
    fetch(new URL(`api/agents/local/${paneId}/${action}`, base), {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const screen = async () => {
    const res = await fetch(new URL(`api/agents/local/${paneId}/screen`, base));
    return ((await res.json()) as { text: string }).text;
  };

  expect((await post("prompt", { text: "hello from smoke" })).status).toBe(200);
  await waitFor(
    async () => (await screen()).includes("got: hello from smoke"),
    "the prompt",
  );

  expect((await post("keys", { keys: ["x", "Y", "enter"] })).status).toBe(200);
  await waitFor(async () => (await screen()).includes("got: xY"), "the keys");

  await herdr("workspace", "focus", otherWorkspace);
  expect((await post("focus", {})).status).toBe(200);
  const snapshot = await herdr("api", "snapshot");
  expect(snapshot.result.snapshot.focused_pane_id).toBe(paneId);

  // Another site's page gets no further than the Origin check.
  const evil = await post(
    "prompt",
    { text: "rm -rf ~" },
    "https://evil.example",
  );
  expect(evil.status).toBe(403);
  expect(await screen()).not.toContain("rm -rf");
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
  const herdrState = () => seen.agents.get(paneId)?.herdr;

  // A turn that ends while no page shows the agent stays unread.
  await session.ama(["agent", "stop", paneId]);
  await waitFor(() => herdrState()?.agent_status === "done", "an unread agent");
  const seq = herdrState()?.state_change_seq;

  // The page names the turns that it showed.
  const turns = herdrState()?.runner?.turns;
  expect((await post("read", { turns })).status).toBe(200);
  await waitFor(() => herdrState()?.agent_status === "idle", "a read agent");
  // A read changes no status count, so it ends no silence.
  expect(herdrState()?.state_change_seq).toBe(seq);

  expect((await post("unread")).status).toBe(200);
  await waitFor(
    () => herdrState()?.agent_status === "done",
    "an agent marked unread",
  );

  // The next tests start from a working agent, as the tests before left it.
  await session.reportAgent(paneId, "omp", "working");
  await waitFor(() => herdrState()?.agent_status === "working", "working");
}, 30_000);

test("a stop sends Esc and waits for Herdr until the agent ends its turn", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const pane = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "stop")
  ).result.root_pane.pane_id;
  // A stand-in pi that draws an empty prompt box between two rules, as Pi
  // does, and ends its turn on Esc, as Pi's hook would report.
  const script = join(session.dir, "stop.sh");
  await Bun.write(
    script,
    `exec -a pi bash -c '
rule=$(printf "─%.0s" $(seq 40))
printf "%s\\n\\n%s\\n" "$rule" "$rule"
while IFS= read -rsn1 key; do
  [ "$key" = $(printf "\\033") ] || continue
  echo "got: esc"
  herdr --session ${session.name} pane report-agent ${pane} --source custom:smoke --agent pi --state idle
done'\n`,
  );
  await herdr("pane", "run", pane, `exec bash ${script}`);
  await waitFor(() => seen.agents.get(pane)?.herdr.agent === "pi", "the pi");
  await session.reportAgent(pane, "pi", "working");
  await waitFor(
    () => seen.agents.get(pane)?.herdr.agent_status === "working",
    "a working pi",
  );
  const stop = () =>
    fetch(new URL(`api/agents/local/${pane}/stop`, base), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: "{}",
    });

  const stopped = await stop();
  expect(await stopped.json()).toEqual({ box: null });
  const screen = await fetch(new URL(`api/agents/local/${pane}/screen`, base));
  const { text } = (await screen.json()) as { text: string };
  expect(text.match(/got: esc/g)).toHaveLength(1);
  // Now it does not work, so a second stop sends nothing.
  expect((await stop()).status).toBe(409);
}, 30_000);

test("a tab rename hides and shows a sub-agent", async () => {
  const tab = seen.agents.get(paneId)?.herdr.tab_id;
  if (!tab) throw new Error("no agent tab");

  await herdr("tab", "rename", tab, "[sub cl] smoke worker");
  await waitFor(() => !seen.agents.has(paneId), "the sub-agent to go");

  await herdr("tab", "rename", tab, "smoke worker");
  await waitFor(() => seen.agents.has(paneId), "the agent to come back");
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
    pane_id: paneId,
  });
  expect(res.status).toBe(202);
  await waitFor(
    () =>
      seen.agents.get(paneId)?.summary?.summary.work ===
      "Echo the lines it gets",
    "the summary",
  );
  // The summary read the transcript.
  expect(await Bun.file(log).text()).toContain("Echo the lines you get.");
  const saved = await Bun.file(join(STATE_DIR, "summaries.json")).json();
  expect(Object.keys(saved.summaries)).toEqual([`local ${paneId}`]);

  // The agent works: its summary is outdated.
  await session.reportAgent(paneId, "omp", "idle");
  await waitFor(
    () => seen.agents.get(paneId)?.outdated === true,
    "the outdated mark",
  );

  const workspace = seen.agents.get(paneId)?.herdr.workspace_id;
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
      env: { ...process.env, HERDR_DASHBOARD_URL: base.origin },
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

test("closing an agent closes its pane, and its tab when it was alone there", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const created = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "close")
  ).result;
  const workspaceId = created.workspace.workspace_id;
  const loneTab = created.tab.tab_id;
  const lone = created.root_pane.pane_id;
  const pairTab = (
    await herdr(
      "tab",
      "create",
      "--workspace",
      workspaceId,
      "--cwd",
      "/tmp",
      "--label",
      "pair",
      "--no-focus",
    )
  ).result;
  const shell = pairTab.root_pane.pane_id;
  const paired = (
    await herdr("pane", "split", shell, "--direction", "right", "--no-focus")
  ).result.pane.pane_id;
  // Herdr takes a reported session only for an agent it knows, such as claude.
  for (const pane of [lone, paired]) {
    await session.runStandIn(pane, "claude");
  }
  await waitFor(
    () =>
      [lone, paired].every((p) => seen.agents.get(p)?.herdr.agent === "claude"),
    "the stand-ins",
  );
  for (const pane of [lone, paired]) {
    await herdr(
      "pane",
      "report-agent-session",
      pane,
      "--source",
      "herdr:claude",
      "--agent",
      "claude",
      "--agent-session-id",
      `smoke-${pane}`,
    );
  }
  await waitFor(
    () =>
      [lone, paired].every(
        (p) => seen.agents.get(p)?.herdr.agent_session?.value === `smoke-${p}`,
      ),
    "the sessions",
  );

  const url = (pane: string) => new URL(`api/agents/local/${pane}/close`, base);
  const ask = async (pane: string) => (await fetch(url(pane))).json();
  const close = (pane: string, body: object) =>
    fetch(url(pane), {
      method: "POST",
      headers: { Origin: base.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  // Alone in its tab: the tab goes too, and the workspace keeps its other tab.
  const lonePlan = await ask(lone);
  expect(lonePlan).toMatchObject({
    agent: "claude",
    session: `smoke-${lone}`,
    tab: loneTab,
    workspace: null,
  });
  const other = await close(lone, {
    agent: "claude",
    session: "someone-else",
    tab: loneTab,
    workspace: null,
  });
  expect(other.status).toBe(409);
  const closed = await close(lone, {
    agent: lonePlan.agent,
    session: lonePlan.session,
    tab: lonePlan.tab,
    workspace: lonePlan.workspace,
  });
  expect(closed.status).toBe(200);

  // Next to a shell: only the pane goes.
  const pairPlan = await ask(paired);
  expect([pairPlan.tab, pairPlan.workspace]).toEqual([null, null]);
  const closedPair = await close(paired, {
    agent: pairPlan.agent,
    session: pairPlan.session,
    tab: pairPlan.tab,
    workspace: pairPlan.workspace,
  });
  expect(closedPair.status).toBe(200);

  const snap = (await herdr("api", "snapshot")).result.snapshot as {
    workspaces: { workspace_id: string }[];
    tabs: { tab_id: string }[];
    panes: { pane_id: string }[];
  };
  const panes = snap.panes.map((p) => p.pane_id);
  expect(panes).toContain(shell);
  expect(panes).not.toContain(lone);
  expect(panes).not.toContain(paired);
  const tabs = snap.tabs.map((t) => t.tab_id);
  expect(tabs).toContain(pairTab.tab.tab_id);
  expect(tabs).not.toContain(loneTab);
  expect(snap.workspaces.map((w) => w.workspace_id)).toContain(workspaceId);
  await waitFor(
    () => !seen.agents.has(lone) && !seen.agents.has(paired),
    "the closed agents to leave the page",
  );
  closedByDashboard.push(lone, paired);
}, 40_000);

/** The panes that the test above closed through the dashboard. */
const closedByDashboard: string[] = [];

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
  expect(md.stdout).toContain(`${MACHINE} · smoke-2 · other`);
  expect(md.stdout).not.toContain("smoke worker");
  const json = await cli("closed", "--machine", MACHINE, "--format", "json");
  expect(JSON.parse(json.stdout)).toEqual(answer);
  await waitFor(
    async () =>
      (await Bun.file(join(STATE_DIR, "closed.json")).json()).length === 2,
    "closed.json",
  );
}, 30_000);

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
    () => seen.agents.get(pane)?.herdr.agent_session?.agent === "claude",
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
    agent: { herdr: { pane_id: pane } },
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
    id: `${sessionId} ${statSync(file).size}`,
    message: { entries: [{ kind: "reply", text: "Done." }] },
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
    const started = (await res.json()) as { workspace: string; pane: string };
    await waitFor(
      () => seen.agents.get(started.pane)?.herdr.agent === "fake",
      "the started agent",
    );
    expect(seen.agents.get(started.pane)?.herdr.cwd).toBe(session.dir);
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
  const { pane } = (await tab.json()) as { pane: string };
  await waitFor(
    () => seen.agents.get(pane)?.herdr.agent === "fake",
    "the agent in the new tab",
  );
  const agent = seen.agents.get(pane)?.herdr;
  expect(agent?.workspace_id).toBe(second.workspace);
  expect(agent?.tab_id).not.toBe(seen.agents.get(second.pane)?.herdr.tab_id);

  const missing = await post("", {
    profile: "pi",
    id: "missing",
    workspaceId: "missing-workspace",
    folder: join(session.dir, "missing"),
    after: null,
  });
  expect(missing.status).toBe(400);
}, 60_000);
