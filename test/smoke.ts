// Smoke test against a throwaway Herdr session. Run it with `just smoke`.
//
// It starts `herdr --session hd-smoke-<pid> server` and runs the dashboard
// against it. It checks that a new workspace, a new agent, and an agent's
// status change reach the SSE stream, and that prompt, keys, and focus reach
// the agent through the dashboard's HTTP API. The test stops and deletes only
// its own session.
//
// It also runs the CLI against the dashboard: GET /api/agents, and a refresh
// that waits for its summary. At the end, it closes two stand-in agents of
// its own through the dashboard, one alone in its tab and one next to a
// shell, and a third in Herdr. It finds all three in GET /api/closed and in
// `herdr-dashboard closed`.
//
// Last, it follows a stand-in Claude agent on its conversation page's live
// stream. The dashboard finds a Claude transcript by its session ID in
// ~/.claude/projects/*/, so the test writes a fake one into
// ~/.claude/projects/-tmp-<session>/ and deletes that folder at the end.
//
// The agent is a stand-in. Herdr prompts only agents it knows, and only while
// it sees their process in the pane, so the stand-in runs bash under the name
// "omp" (Herdr reads argv[0]). It echoes each line it gets as "got: <line>".
// The test sets its status with `herdr pane report-agent`.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "../src/herdr/client.ts";
import { localTarget } from "../src/herdr/targets.ts";
import type { LiveMessage } from "../src/server/conversation.ts";
import { startDashboard } from "../src/server/server.ts";
import type { AgentView, Change, WorkspaceView } from "../src/server/state.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";

const SESSION = `hd-smoke-${process.pid}`;
const FAKE_AGENT = join(tmpdir(), `${SESSION}-agent.sh`);
// Herdr takes a reported session only for an agent it knows, such as claude.
const FAKE_CLAUDE = join(tmpdir(), `${SESSION}-claude.sh`);
const STATE_DIR = join(tmpdir(), `${SESSION}-state`);
const TRANSCRIPT_DIR = join(
  homedir(),
  ".claude",
  "projects",
  `-tmp-${SESSION}`,
);

// Every command names the test session with --session, which wins over the
// HERDR_* variables. As a second guard, `just smoke` starts this test without
// any of them. Deleting them here would not help: Bun.spawn passes on the
// environment that the process started with.
const inherited = Object.keys(process.env).filter((k) =>
  k.startsWith("HERDR_"),
);
if (inherited.length) {
  throw new Error(
    `run this test with \`just smoke\`; it got ${inherited.join(", ")}`,
  );
}

async function herdr(...args: string[]) {
  const proc = Bun.spawn(["herdr", "--session", SESSION, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`herdr ${args.join(" ")}: ${err.trim()}`);
  return out.trim() ? JSON.parse(out) : null;
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string) {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
    try {
      if (await check()) return;
    } catch {
      // Not ready yet.
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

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

let server: Bun.Subprocess | undefined;
let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
const sse = new AbortController();
let paneId = "";
let otherWorkspace = "";

beforeAll(async () => {
  server = Bun.spawn(["herdr", "--session", SESSION, "server"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await waitFor(async () => {
    await request(localTarget(SESSION), "ping");
    return true;
  }, "the test session");
  const created = await herdr(
    "workspace",
    "create",
    "--cwd",
    "/tmp",
    "--label",
    "smoke",
  );
  paneId = created.result.root_pane.pane_id;
  await Bun.write(
    FAKE_CLAUDE,
    `exec -a claude bash -c 'while IFS= read -r line; do echo "got: $line"; done'\n`,
  );

  dashboard = await startDashboard({
    targets: [localTarget(SESSION)],
    port: 0,
    staleDays: 7,
    effort: "low",
    concurrency: 2,
    stateDir: STATE_DIR,
    // No such file: the defaults.
    configFile: join(STATE_DIR, "config.yaml"),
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
  rmSync(FAKE_AGENT, { force: true });
  rmSync(FAKE_CLAUDE, { force: true });
  rmSync(STATE_DIR, { recursive: true, force: true });
  rmSync(TRANSCRIPT_DIR, { recursive: true, force: true });
  sse.abort();
  await dashboard?.stop();
  await herdr("server", "stop").catch(() => {});
  server?.kill();
  await server?.exited;
  const del = Bun.spawn(["herdr", "session", "delete", SESSION], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await del.exited;
}, 30_000); // `herdr server stop` may wait up to 15 s

test("a new workspace reaches the SSE stream", async () => {
  const created = await herdr(
    "workspace",
    "create",
    "--cwd",
    "/tmp",
    "--label",
    "smoke-2",
  );
  otherWorkspace = created.result.workspace.workspace_id;
  await waitFor(
    () => seen.workspaces.some((w) => w.label === "smoke-2"),
    "workspace smoke-2",
  );
}, 20_000);

test("a new agent and its status change reach the SSE stream", async () => {
  await Bun.write(
    FAKE_AGENT,
    `exec -a omp bash -c 'while IFS= read -r line; do echo "got: $line"; done'\n`,
  );
  await herdr("pane", "run", paneId, `exec bash ${FAKE_AGENT}`);
  await waitFor(
    () => seen.agents.get(paneId)?.herdr.agent === "omp",
    "the new agent",
  );

  const report = (state: string) =>
    herdr(
      "pane",
      "report-agent",
      paneId,
      "--source",
      "custom:smoke",
      "--agent",
      "omp",
      "--state",
      state,
    );

  await report("idle");
  await waitFor(
    () => seen.agents.get(paneId)?.herdr.agent_status === "idle",
    "the reported state",
  );

  await report("working");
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
  // The stand-in has no transcript, so the pane's text stood in.
  expect(await Bun.file(log).text()).toContain(
    "Recent terminal text of the agent's pane",
  );
  const saved = await Bun.file(join(STATE_DIR, "summaries.json")).json();
  expect(Object.keys(saved.summaries)).toEqual([`local pane ${paneId}`]);

  // The agent works: its summary is outdated.
  await herdr(
    "pane",
    "report-agent",
    paneId,
    "--source",
    "custom:smoke",
    "--agent",
    "omp",
    "--state",
    "idle",
  );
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
  const id = `${hostname()}:${paneId}`;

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
  for (const pane of [lone, paired]) {
    await herdr("pane", "run", pane, `exec bash ${FAKE_CLAUDE}`);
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
  const [lone, paired] = closedByDashboard;
  if (!lone || !paired) throw new Error("the close test did not run");
  // The first stand-in closes in Herdr.
  await herdr("pane", "close", paneId);
  await waitFor(() => !seen.agents.has(paneId), "the stand-in to leave");

  const res = await fetch(new URL("api/closed", base));
  const answer = (await res.json()) as ClosedAgentsJson;
  expect(answer.machines).toEqual([hostname()]);
  const bySession = (value: string | null) =>
    answer.entries.find((e) => (e.session?.value ?? null) === value);
  const omp = bySession(null);
  const loneEntry = bySession(`smoke-${lone}`);
  const pair = bySession(`smoke-${paired}`);
  expect(answer.entries).toHaveLength(3);
  // One snapshot can see both dashboard closes, so only the stand-in that
  // closed in Herdr later comes first for sure.
  expect(answer.entries[0]).toBe(omp);
  expect(omp).toMatchObject({
    agent: "omp",
    closedBy: "herdr",
    tabLabel: "smoke worker",
    work: "Echo lines, again",
    resume: null,
    transcriptDeleted: false,
  });
  expect(loneEntry).toMatchObject({ agent: "claude", closedBy: "dashboard" });
  // The stand-ins have no transcript, so the check finds none.
  expect(pair).toMatchObject({
    agent: "claude",
    closedBy: "dashboard",
    tabLabel: "pair",
    workspaceLabel: "close",
    resume: null,
    conversation: null,
    transcriptDeleted: true,
  });

  const md = await cli("closed", "--search", "pair");
  expect(md.code).toBe(0);
  expect(md.stdout).toContain("## Today");
  expect(md.stdout).toContain(`${hostname()} · close · pair`);
  expect(md.stdout).not.toContain("smoke worker");
  const json = await cli("closed", "--machine", hostname(), "--format", "json");
  expect(JSON.parse(json.stdout)).toEqual(answer);
  await waitFor(
    async () =>
      (await Bun.file(join(STATE_DIR, "closed.json")).json()).length === 3,
    "closed.json",
  );
}, 30_000);

test("the live stream sends the conversation, and a prompt reaches the agent", async () => {
  const base = dashboard?.url;
  if (!base) throw new Error("no dashboard");
  const pane = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "chat")
  ).result.root_pane.pane_id;
  await herdr("pane", "run", pane, `exec bash ${FAKE_CLAUDE}`);
  await waitFor(
    () => seen.agents.get(pane)?.herdr.agent === "claude",
    "the stand-in",
  );
  const session = crypto.randomUUID();
  const file = join(TRANSCRIPT_DIR, `${session}.jsonl`);
  const line = (type: "user" | "assistant", text: string) =>
    `${JSON.stringify({ type, timestamp: new Date().toISOString(), message: { role: type, content: text } })}\n`;
  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  await Bun.write(
    file,
    line("user", "Echo what I type.") + line("assistant", "I will."),
  );
  await herdr(
    "pane",
    "report-agent-session",
    pane,
    "--source",
    "herdr:claude",
    "--agent",
    "claude",
    "--agent-session-id",
    session,
  );
  await waitFor(
    () => seen.agents.get(pane)?.herdr.agent_session?.value === session,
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
    id: `${session} ${statSync(file).size}`,
    message: {
      session,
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
    id: `${session} ${statSync(file).size}`,
    message: { entries: [{ kind: "reply", text: "Done." }] },
  });

  expect((await post("prompt", { text: "hello claude" })).status).toBe(200);
  // The recent lines may hold ANSI escape sequences for colors.
  await waitFor(async () => {
    const screen = await (await fetch(api("screen?source=recent"))).json();
    return (screen as { text: string }).text.includes("got: hello claude");
  }, "the prompt in the recent lines");

  // Closing the agent ends the stream, and with it the transcript's follower.
  expect(
    (await post("close", await (await fetch(api("close"))).json())).status,
  ).toBe(200);
  await ended;
  expect(live.at(-1)?.message).toMatchObject({ type: "agent", agent: null });
}, 40_000);
