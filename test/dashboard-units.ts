// The dashboard on the machine layer: fake agents as real units
// (src/runner/units.ts), and a dashboard that follows their session. Run it
// with `just dashboard-units`. Its name keeps it out of `just test`, since
// it needs systemd or launchd.
//
// The session is ama-test-<pid>-1, and the state and runtime folders are
// this check's own, so the check never sees Robert's agents. It kills
// exactly the units that it started, also when it fails.

import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { claudeFake, claudeTranscript } from "../src/runner/fixtures/switch.ts";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { type Conversation, PROTO } from "../src/runner/record.ts";
import { LOG, START } from "../src/runner/runner.ts";
import { killUnit, unitName, unitState } from "../src/runner/units.ts";
import type { ClosePlan } from "../src/server/actions.ts";
import type { OlderPage } from "../src/server/conversation.ts";
import { testMcpBackend } from "../src/server/fixtures/mcp.ts";
import type { SwitchPlan } from "../src/server/harness.ts";
import { startDashboard } from "../src/server/server.ts";
import type { State } from "../src/server/state.ts";
import type { FamilyJson } from "../src/view/branches.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";
import { WATCH_MS } from "./fake-session.ts";

const MAIN = new URL("../src/main.ts", import.meta.url).pathname;
const OLD_RUNNER = new URL("old-runner.ts", import.meta.url).pathname;

const root = await mkdtemp(join(tmpdir(), "ama-dashboard-"));
const folder = join(root, "folder");
await mkdir(folder);
const session = `ama-test-${process.pid}-1`;
// The dashboard's machine client runs ama with the server's environment.
process.env.AMA_STATE_DIR = join(root, "state");
process.env.AMA_RUNTIME_DIR = join(root, "run");
process.env.AMA_WATCH_MS = WATCH_MS;
// The caller's own agent variables would make a parent or pick a session.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(AMA_AGENT|AMA_SESSION|AMA_WORKSPACE|HERDR_)/.test(key),
  ),
) as Record<string, string>;
/** The agents that this check started, whose units it kills. */
const started: string[] = [];
/** The agents whose cleanup the stand-in for Codex checked. */
const cleanupChecks: string[] = [];
let dashboard: Awaited<ReturnType<typeof startDashboard>> | null = null;

afterAll(async () => {
  await dashboard?.stop();
  for (const id of started) await killUnit(session, id, env);
  await rm(root, { recursive: true });
});

async function ama(args: string[], stdin = "") {
  const child = Bun.spawn(
    [process.execPath, MAIN, ...args, "--session", session],
    {
      env,
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`ama ${args.join(" ")} failed (${code}): ${stderr}`);
  }
  return stdout;
}

const fake = JSON.stringify({
  harness: "fake",
  name: "fake",
  command: process.execPath,
  args: [FAKE_HARNESS],
  env: {},
});

/**
 * The fake profile `name` of a harness switch in config.yaml, whose
 * conversations are Claude Code transcripts in its own config folder.
 */
function switchProfile(name: string): string {
  const { command, args } = claudeFake(root, name);
  return `  ${name}:
    harness: fake
    command: ${JSON.stringify(command)}
    args: ${JSON.stringify(args)}
`;
}

async function start(id: string, workspace: string, more: string[] = []) {
  started.push(id);
  await ama(
    [
      "agent",
      "start",
      "--id",
      id,
      "--name",
      `agent ${id}`,
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      workspace,
      ...more,
    ],
    fake,
  );
}

/**
 * A dashboard that follows the session, with its state folder in `root`, so
 * that a second one finds what the first saved. A stand-in answers the
 * cleanup's check, so no Codex runs.
 */
function openDashboard(stateDir = join(root, "dashboard")) {
  return startDashboard({
    targets: [{ id: "local", label: "box", session, ssh: null }],
    port: 0,
    concurrency: 1,
    stateDir,
    configFile: join(root, "config.yaml"),
    mcp: testMcpBackend(join(root, "mcp-home")),
    cleanup: {
      readTranscript: async () => ({
        lastActivity: null,
        excerpt: "User:\n/cleanup",
        firstPrompt: null,
        context: null,
      }),
      async classifyCleanup({ agent }) {
        cleanupChecks.push(agent.id);
        return "CLEANUP_DONE";
      },
    },
  });
}

async function waitFor(check: () => Promise<boolean>, what: string) {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function get<T>(path: string): Promise<T> {
  if (!dashboard) throw new Error("no dashboard");
  const res = await fetch(new URL(path, dashboard.url));
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

const agents = async () =>
  (await get<State>("api/state")).targets[0]?.agents ?? [];
const agentView = async (id: string) =>
  (await agents()).find((a) => a.record.id === id);
const status = async (id: string) => (await agentView(id))?.record.status;
const unread = async (id: string) => (await agentView(id))?.record.unread;

async function post(path: string, body: unknown): Promise<Response> {
  if (!dashboard) throw new Error("no dashboard");
  const url = new URL(path, dashboard.url);
  return fetch(url, {
    method: "POST",
    headers: { origin: url.origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("the dashboard shows a session's fake agents with their statuses, workspaces, and order", async () => {
  for (const [id, name] of [
    ["w1", "first"],
    ["w2", "second"],
  ]) {
    await ama([
      "workspace",
      "create",
      "--id",
      id as string,
      "--name",
      name as string,
      "--folder",
      folder,
    ]);
  }
  // The start order differs from the workspaces' order.
  await start("idle", "w2");
  await start("unread", "w1");
  await start("blocked", "w1");
  await start("working", "w1");
  await start("sub", "w1", ["--parent", "unread"]);
  await ama(["agent", "prompt", "unread", "hello"]);
  await ama(["agent", "prompt", "blocked", "ask choice"]);
  await ama(["agent", "prompt", "working", "work 60000"]);

  const config = join(root, "config.yaml");
  // The Start dialog's profiles: the fake harness, and a program that is not there.
  // Codex would run only for a refresh, which this check never asks for,
  // and for a cleanup's check, which a stand-in answers. The cleanup needs
  // the provider.
  await writeFile(
    config,
    `summaries:
  provider: codex
default-agent: fake
profiles:
  fake:
    harness: fake
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(FAKE_HARNESS)}]
  broken:
    harness: fake
    command: no-such-program-${process.pid}
${["fake-a", "fake-b"].map(switchProfile).join("")}`,
  );
  dashboard = await openDashboard();

  await waitFor(
    async () =>
      (await agents()).find((a) => a.record.id === "blocked")?.record.status ===
      "blocked",
    "the blocked agent",
  );
  const state = await get<State>("api/state");
  const [target] = state.targets;
  expect(target).toMatchObject({ status: "online", error: null });
  expect(target?.workspaces.map((w) => [w.id, w.label, w.number])).toEqual([
    ["w1", "first", 1],
    ["w2", "second", 2],
  ]);
  // The sub-agent stays hidden, and the others come in the workspaces' order.
  expect(
    target?.agents.map((a) => [
      a.record.id,
      a.record.status,
      a.record.unread,
      a.order,
    ]),
  ).toEqual([
    ["unread", "idle", true, 0],
    ["blocked", "blocked", false, 1],
    ["working", "working", false, 2],
    ["idle", "idle", false, 3],
  ]);
  const blocked = target?.agents[1]?.record;
  expect(blocked?.runner?.requests).toHaveLength(1);
  expect(blocked?.conversation?.agent).toBe("fake");

  const view = await get<AgentsJson>(
    "api/agents?show=all&sort=workspace-order&group=none",
  );
  expect(
    view.groups[0]?.agents.map((a) => [
      a.id,
      a.status,
      a.unread,
      a.workspaceLabel,
    ]),
  ).toEqual([
    ["box:unread", "unsummarized", true, "first"],
    ["box:blocked", "blocked", false, "first"],
    ["box:working", "working", false, "first"],
    ["box:idle", "unsummarized", false, "second"],
  ]);

  // The form's question comes from the record, under the request's ID.
  const request = blocked?.runner?.requests[0];
  expect(target?.agents[1]?.question).toEqual({
    ...request?.question,
    agent: "fake",
    callId: request?.id,
    kind: "choice",
    endsAt: null,
  } as never);

  // The conversation page marks the turn that it shows read, and the
  // overview marks it unread again, through the runner.
  expect((await post("api/agents/box/unread/read", { turns: 1 })).status).toBe(
    200,
  );
  await waitFor(async () => (await status("unread")) === "idle", "read");
  expect((await post("api/agents/box/unread/unread", {})).status).toBe(200);
  await waitFor(async () => (await unread("unread")) === true, "unread");

  // A prompt during the turn waits in the queue, and its retry under the
  // same ID runs once. A stop returns it.
  const queued = { id: "p1", at: Date.now(), text: "later" };
  for (const _ of [1, 2]) {
    expect((await post("api/agents/box/working/prompt", queued)).status).toBe(
      200,
    );
  }
  await waitFor(
    async () =>
      (await agents()).find((a) => a.record.id === "working")?.record.runner
        ?.queue.length === 1,
    "the queued prompt",
  );
  const stop = await post("api/agents/box/working/stop", {});
  expect((await stop.json()).prompts.map((p: { id: string }) => p.id)).toEqual([
    "p1",
  ]);
  await waitFor(async () => (await unread("working")) === true, "the stop");

  // A closed agent leaves the open agents, and its workspace with it.
  await ama(["agent", "close", "idle"]);
  await waitFor(
    async () => !(await agents()).some((a) => a.record.id === "idle"),
    "the closed agent to go",
  );
  const after = (await get<State>("api/state")).targets[0];
  expect(after?.workspaces.map((w) => w.id)).toEqual(["w1"]);
}, 60_000);

test("the form answers the oldest request, and another dashboard's answer wins", async () => {
  // A permission, then a plan that ends by itself.
  await ama(["agent", "prompt", "working", "ask permission; ask plan 60000"]);
  await waitFor(
    async () => (await agentView("working"))?.question?.tool === "Bash",
    "the permission",
  );
  const permission = (await agentView("working"))?.question;
  expect(permission).toMatchObject({ kind: "permission", endsAt: null });
  // A text answers with a reason.
  const answered = await post("api/agents/box/working/answer", {
    callId: permission?.callId,
    answers: [{ picks: [], text: "not now" }],
  });
  expect(answered.status).toBe(200);
  await waitFor(
    async () => (await agentView("working"))?.question?.tool === "plan",
    "the plan",
  );
  const plan = (await agentView("working"))?.question;
  expect(plan && "kind" in plan && plan.endsAt).toBeGreaterThan(Date.now());
  // An answer that does not fit the question is the runner's to refuse.
  const misfit = await post("api/agents/box/working/answer", {
    callId: plan?.callId,
    answers: [{ picks: [7], text: "" }],
  });
  expect(misfit.status).toBe(400);

  // Another client answers first. The form's request leaves the view, and
  // this dashboard's late answer finds it gone.
  await ama(["agent", "answer", "working", "1"]);
  await waitFor(async () => (await status("working")) !== "blocked", "the end");
  expect((await agentView("working"))?.question).toBeNull();
  const late = await post("api/agents/box/working/answer", {
    callId: plan?.callId,
    answers: [{ picks: [0], text: "" }],
  });
  expect(late.status).toBe(409);
  expect((await late.json()).error).toStartWith("The request is gone");

  // A request of a kind that no form shows gets declined, with a note.
  await ama(["agent", "prompt", "working", "ask survey"]);
  await waitFor(
    async () =>
      ((await agentView("working"))?.record.runner?.notes.length ?? 0) > 0,
    "the note",
  );
  expect((await agentView("working"))?.record.runner?.notes.at(-1)?.text).toBe(
    "declined a request of the kind survey, which no form shows",
  );
}, 60_000);

test("the Start routes start a profile's agent, also in a new workspace after the selected one", async () => {
  started.push("s1", "s2", "bad");
  const first = {
    profile: "fake",
    id: "s1",
    workspaceId: "w3",
    folder,
    after: "w1",
    workspaceLabel: "third",
    name: "started one",
    labels: ["mine"],
  };
  // A start that is sent twice starts one agent.
  for (const _ of [1, 2]) {
    const res = await post("api/workspaces/box", first);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspace: "w3", agentId: "s1" });
  }
  // The route starts only in a workspace that the dashboard lists, and the
  // watch can bring the new one after the start answered, as the page sees.
  await waitFor(
    async () =>
      (await get<State>("api/state")).targets[0]?.workspaces.some(
        (w) => w.id === "w3",
      ) ?? false,
    "the new workspace",
  );
  const second = await post("api/workspaces/box/w3/agents", {
    profile: "fake",
    id: "s2",
    folder,
  });
  expect(second.status).toBe(200);
  await waitFor(async () => !!(await agentView("s2")), "the started agents");
  const target = (await get<State>("api/state")).targets[0];
  // w2 has no open agent, and the new workspace sits between w1 and w2.
  expect(target?.workspaces.map((w) => w.id)).toEqual(["w1", "w3"]);
  const records = JSON.parse(await ama(["agent", "list"]));
  expect(
    records.agents.filter((a: { id: string }) => a.id === "s1"),
  ).toHaveLength(1);
  expect(
    records.workspaces.find((w: { id: string }) => w.id === "w3"),
  ).toMatchObject({ name: "third", order: 0.5 });
  const view = await get<AgentsJson>("api/agents?show=all&group=none");
  const s1 = view.groups[0]?.agents.find((a) => a.id === "box:s1");
  expect(s1).toMatchObject({ name: "started one", labels: ["mine"] });

  // A start that fails says why, with the runner's log.
  const bad = await post("api/workspaces/box/w3/agents", {
    profile: "broken",
    id: "bad",
    folder,
  });
  expect(bad.status).toBe(502);
  const { error } = await bad.json();
  expect(error).toContain(`no-such-program-${process.pid}`);
  expect(error).toContain("The end of the runner's log:");
}, 60_000);

test("Close closes an agent through its runner, and close-and-cleanup once its cleanup is done", async () => {
  // The dialog names the agent and its workspace.
  const plan = await get<ClosePlan>("api/agents/box/s2/close");
  expect(plan).toMatchObject({ agentId: "s2", workspaceLabel: "third" });
  expect((await post("api/agents/box/s2/close", plan)).status).toBe(200);
  await waitFor(async () => !(await agentView("s2")), "the closed agent");
  expect(JSON.parse(await ama(["agent", "get", "s2"])).closed).toMatchObject({
    by: "request",
  });

  // The fake takes /cleanup as a turn that ends at once. The check after
  // it finds the cleanup done, and the runner closes the agent.
  const cleanup = await get<ClosePlan>("api/agents/box/s1/close");
  expect((await post("api/agents/box/s1/cleanup", cleanup)).status).toBe(200);
  await waitFor(async () => !(await agentView("s1")), "the cleanup's close");
  expect(cleanupChecks).toEqual(["s1"]);
  const s1 = JSON.parse(await ama(["agent", "get", "s1"]));
  expect(s1).toMatchObject({ turns: 1, closed: { by: "request" } });
}, 60_000);

test("the closed list holds the closed agents, also those that closed or went while the dashboard was down", async () => {
  const listed = async (search = "") =>
    (
      await get<ClosedAgentsJson>(
        `api/closed?search=${encodeURIComponent(search)}`,
      )
    ).entries;
  const nameOf = async (id: string) =>
    JSON.parse(await ama(["agent", "get", id])).name as string;
  const [s2, bad] = [await nameOf("s2"), await nameOf("bad")];
  // The watch brought each close with its final record, newest first.
  await waitFor(async () => (await listed()).length === 4, "the closed list");
  expect((await listed()).map((e) => [e.name, e.reason])).toEqual([
    ["started one", "closed on request"],
    [s2, "closed on request"],
    [bad, expect.stringContaining(`no-such-program-${process.pid}`)],
    ["agent idle", "closed on request"],
  ]);
  // The labels of the start stay with the entry, and the search finds it.
  expect((await listed("started")).map((e) => [e.name, e.labels])).toEqual([
    ["started one", ["mine"]],
  ]);

  // Forget deletes the agent's folder too. s2 and the failed start have
  // the folder's name, so the reason tells them apart.
  const forgotten = (await listed()).find(
    (e) => e.name === s2 && e.reason === "closed on request",
  );
  expect(
    (
      await post(
        `api/closed/${encodeURIComponent(forgotten?.machine ?? "")}/${encodeURIComponent(forgotten?.agentId ?? "")}/forget`,
        {},
      )
    ).status,
  ).toBe(200);
  await expect(ama(["agent", "get", "s2"])).rejects.toThrow("no agent s2");
  expect((await listed()).map((e) => e.reason)).toEqual([
    "closed on request",
    expect.stringContaining(`no-such-program-${process.pid}`),
    "closed on request",
  ]);

  // While no dashboard runs, an agent closes, another dashboard forgets
  // one, and a runner dies, which writes nothing.
  await dashboard?.stop();
  dashboard = null;
  await ama(["agent", "close", "unread"]);
  await ama(["agent", "forget", "idle"]);
  await killUnit(session, "blocked", env);
  await waitFor(
    async () => JSON.parse(await ama(["agent", "get", "blocked"])).closed,
    "the runner's death",
  );

  // The next dashboard finds all of it at its connect, and keeps what the
  // first one knew.
  dashboard = await openDashboard();
  await waitFor(
    async () => (await listed()).some((e) => e.name === "agent unread"),
    "the closes from while the dashboard was down",
  );
  expect((await listed()).map((e) => [e.name, e.reason])).toEqual([
    ["agent unread", "closed on request"],
    ["started one", "closed on request"],
    [bad, expect.stringContaining(`no-such-program-${process.pid}`)],
    ["agent blocked", "the runner died"],
  ]);
  expect((await listed("started"))[0]?.labels).toEqual(["mine"]);

  // A close with forget (C-u k) leaves no entry and no record.
  await start("gone", "w1");
  await waitFor(async () => Boolean(await agentView("gone")), "the start");
  const gone = await post("api/agents/box/gone/close", { forget: true });
  expect(gone.status, await gone.clone().text()).toBe(200);
  await expect(ama(["agent", "get", "gone"])).rejects.toThrow("no agent gone");
  await waitFor(async () => !(await agentView("gone")), "the forgotten agent");
  await waitFor(
    async () => !(await listed()).some((e) => e.name === "agent gone"),
    "no entry of the forgotten agent",
  );
}, 60_000);

test("Resume brings a closed agent back under its ID, with its labels and held prompts, and Restart starts a new runner", async () => {
  const listed = async () =>
    (await get<ClosedAgentsJson>("api/closed")).entries;
  // A turn runs and a prompt waits behind it when the agent closes.
  await start("again", "w1");
  await ama(["agent", "prompt", "again", "work 60000"]);
  await waitFor(
    async () => (await status("again")) === "working",
    "the working agent",
  );
  expect(
    (
      await post("api/agents/box/again/prompt", {
        id: "held1",
        at: Date.now(),
        text: "after the turn",
      })
    ).status,
  ).toBe(200);
  expect(
    (await post("api/agents/box/again/labels", { add: ["keep"] })).status,
  ).toBe(200);
  await ama(["agent", "close", "again"]);
  await waitFor(
    async () => (await listed()).some((e) => e.name === "agent again"),
    "the closed entry",
  );
  const entry = (await listed()).find((e) => e.name === "agent again");
  expect(entry).toMatchObject({ resumable: true, labels: ["keep"] });
  const { log } = await get<{ log: string }>(entry?.log ?? "");
  expect(log).toContain("starts the agent");

  // Resume answers once the watch lists the agent again.
  const resumed = await post(
    `api/closed/${encodeURIComponent(entry?.machine ?? "")}/${encodeURIComponent(entry?.agentId ?? "")}/resume`,
    {},
  );
  expect(resumed.status).toBe(200);
  expect(await resumed.json()).toEqual({
    workspace: "w1",
    agentId: "again",
    conversation: "/agents/box/again",
  });
  // The silence comes back too, but the fake writes no transcript, so the
  // tracker takes a status change that the watch sees as activity, which
  // ends it: requests.test.ts checks that a resume carries it.
  const back = await agentView("again");
  expect(back?.labels).toEqual(["keep"]);
  // The old queue does not run: it is held, and Take out moves it.
  expect(back?.record.runner?.queue).toMatchObject([
    { id: "held1", text: "after the turn", held: true },
  ]);
  // The answer can come while the watch still shows the runner's start.
  await waitFor(async () => (await status("again")) === "idle", "idle");
  expect((await listed()).some((e) => e.name === "agent again")).toBe(false);

  // Restart runs the agent with a new runner.
  const pid = back?.record.runner?.run?.pid;
  expect((await post("api/agents/box/again/restart", {})).status).toBe(200);
  await waitFor(
    async () => (await agentView("again"))?.record.runner?.run?.pid !== pid,
    "the new runner",
  );
  expect((await agentView("again"))?.labels).toEqual(["keep"]);
  const taken = await post("api/agents/box/again/dequeue", { prompt: "held1" });
  expect((await taken.json()).prompt).toMatchObject({ text: "after the turn" });
}, 60_000);

test("Resume says that the agent's folder is gone, and resumes it in another one", async () => {
  const listed = async () =>
    (await get<ClosedAgentsJson>("api/closed")).entries;
  const gone = join(root, "gone");
  await mkdir(gone);
  started.push("moved");
  await ama(
    [
      "agent",
      "start",
      "--id",
      "moved",
      "--name",
      "agent moved",
      "--profile",
      "-",
      "--folder",
      gone,
      "--workspace",
      "w1",
    ],
    fake,
  );
  await waitFor(async () => !!(await agentView("moved")), "the started agent");
  await ama(["agent", "close", "moved"]);
  await waitFor(
    async () => (await listed()).some((e) => e.name === "agent moved"),
    "the closed entry",
  );
  await rm(gone, { recursive: true });
  const entry = (await listed()).find((e) => e.name === "agent moved");
  const route = `api/closed/${encodeURIComponent(entry?.machine ?? "")}/${encodeURIComponent(entry?.agentId ?? "")}/resume`;
  const refused = await post(route, {});
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ folderGone: true });
  // A picked folder that is gone too gets the same answer.
  expect((await post(route, { folder: gone })).status).toBe(409);
  expect((await post(route, { folder: "relative" })).status).toBe(400);
  const resumed = await post(route, { folder });
  expect(resumed.status).toBe(200);
  expect((await resumed.json()).conversation).toBe("/agents/box/moved");
  expect((await agentView("moved"))?.record.cwd).toBe(folder);
}, 60_000);

test("an open agent gets a new name and workspace through its runner, and a workspace a new name and place", async () => {
  expect(
    (await post("api/agents/box/again/rename", { name: "renamed one" })).status,
  ).toBe(200);
  await waitFor(
    async () => (await agentView("again"))?.record.name === "renamed one",
    "the new name",
  );
  // The pick lists every workspace of the machine, also one without an open agent.
  const { workspaces } = await get<{ workspaces: { id: string }[] }>(
    "api/agents/box/again/move",
  );
  expect(workspaces.map((w) => w.id)).toEqual(["w1", "w3", "w2"]);
  expect(
    (await post("api/agents/box/again/move", { workspace: "w2" })).status,
  ).toBe(200);
  await waitFor(
    async () => (await agentView("again"))?.record.workspaceId === "w2",
    "the move",
  );
  const record = JSON.parse(await ama(["agent", "get", "again"]));
  expect(record).toMatchObject({
    name: "renamed one",
    workspace: { id: "w2", name: "second" },
  });

  // A workspace keeps its ID, so its labels stay with it.
  const renamed = await post("api/workspaces/box/w2/rename", {
    name: "it's -- 2nd",
  });
  expect(renamed.status).toBe(200);
  expect(
    (await post("api/workspaces/box/w2/move", { after: null })).status,
  ).toBe(200);
  await waitFor(
    async () =>
      (await get<State>("api/state")).targets[0]?.workspaces[0]?.label ===
      "it's -- 2nd",
    "the renamed workspace first",
  );

  // A closed agent waits for its resume, unchanged.
  expect(
    (await post("api/agents/box/unread/rename", { name: "x" })).status,
  ).toBe(404);
}, 60_000);

test("Fork starts a new agent on a copy of the agent's conversation, in its workspace", async () => {
  const source = await agentView("again");
  // The page sends a fork again under its ID when the answer got lost, as
  // at a restart of the server: the second starts no second agent.
  const body = { name: "forked", id: crypto.randomUUID() };
  const res = await post("api/agents/box/again/fork", body);
  expect(res.status).toBe(200);
  const { workspace, agentId: pane, conversation } = await res.json();
  started.push(pane);
  const again = await post("api/agents/box/again/fork", body);
  expect((await again.json()).agentId).toBe(pane);
  expect(workspace).toBe("w2");
  expect(conversation).toBe(`/agents/box/${pane}`);
  const fork = await agentView(pane);
  expect(fork?.record).toMatchObject({ name: "forked", workspaceId: "w2" });
  expect(fork?.record.runner?.profile).toBe("fake");
  // The start asked for a fork of the agent's conversation, and the fake
  // harness names a new one for it.
  const params = JSON.parse(
    await readFile(
      join(agentDir(sessionPaths(session, env), pane), START),
      "utf8",
    ),
  );
  expect(params.from).toEqual({
    conversation: expect.objectContaining({
      value: source?.record.conversation?.value,
    }),
    fork: true,
  });
  // The fork is a branch of the agent, whose conversation has no turn.
  expect(params.branch).toEqual({ parent: "again", turns: 0 });
  await waitFor(
    async () => !!(await agentView(pane))?.record.conversation,
    "the fork's conversation",
  );
  expect((await agentView(pane))?.record.conversation?.value).not.toBe(
    source?.record.conversation?.value,
  );
}, 60_000);

test("a fork at a block starts a branch that keeps the turns up to the block's, and the family answers it", async () => {
  const conversation = crypto.randomUUID();
  await claudeTranscript(root, "fake-b", conversation, [
    ["First?", "One."],
    ["Second?", "Two."],
    ["Third?", "Three."],
  ]);
  started.push("tree");
  await ama(
    [
      "agent",
      "start",
      "--id",
      "tree",
      "--name",
      "tree",
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
      "--continue",
      conversation,
    ],
    JSON.stringify({ harness: "fake", ...claudeFake(root, "fake-b") }),
  );
  await waitFor(
    async () =>
      (
        (await agentView("tree"))?.record.conversation as
          | Conversation
          | undefined
      )?.configDir === join(root, "fake-b"),
    "the agent's conversation in its config folder",
  );
  const { entries } = await get<OlderPage>("api/agents/box/tree/conversation");
  const find = (kind: string, text: string) => {
    const found = entries.find(
      (e) => e.kind === kind && "text" in e && e.text === text,
    );
    if (!found) throw new Error(`no ${kind} ${text}`);
    return found as typeof found & { id?: string };
  };
  // The fork names the second turn's reply: the branch keeps two turns.
  const res = await post("api/agents/box/tree/fork", {
    name: "branch",
    id: crypto.randomUUID(),
    at: find("reply", "Two.").at,
  });
  expect(res.status).toBe(200);
  const { agentId: pane } = await res.json();
  started.push(pane);
  const dir = agentDir(sessionPaths(session, env), pane);
  const params = JSON.parse(await readFile(join(dir, START), "utf8"));
  expect(params.branch).toEqual({ parent: "tree", turns: 2 });
  expect(params.from.cut).toEqual({
    last: find("prompt", "Second?").id,
    next: find("prompt", "Third?").id,
  });
  await waitFor(
    async () =>
      (await readFile(join(dir, LOG), "utf8")).includes(
        `forked before: ${find("prompt", "Third?").id}`,
      ),
    "the fake's fork at the cut",
  );
  // The fake writes no transcript, so the check writes the branch's: the
  // two turns that it kept, and one of its own.
  await waitFor(
    async () => !!(await agentView(pane))?.record.conversation,
    "the branch's conversation",
  );
  const own = (await agentView(pane))?.record.conversation?.value as string;
  await claudeTranscript(root, "fake-b", own, [
    ["First?", "One."],
    ["Second?", "Two."],
    ["Other?", "Else."],
  ]);
  // A block that no turn holds starts nothing.
  const bad = await post("api/agents/box/tree/fork", {
    name: "none",
    id: crypto.randomUUID(),
    at: 1,
  });
  expect(bad.status).toBeGreaterThanOrEqual(400);

  const family = await get<FamilyJson>(`api/branches?agent=box:${pane}`);
  expect(family.asked).toBe(pane);
  expect(
    family.branches.map((b) => [
      b.id,
      b.parent,
      b.shared,
      b.turns.map((t) => `${t.number} ${t.text}`),
    ]),
  ).toEqual([
    ["tree", null, 0, ["1 First?", "2 Second?", "3 Third?"]],
    [pane, "tree", 2, ["3 Other?"]],
  ]);
  expect(family.branches[1]?.agent).toMatchObject({
    name: "branch",
    harness: "fake",
    address: `/agents/box/${pane}`,
  });
  const view = await get<AgentsJson>("api/agents?show=all&group=none");
  expect(
    view.groups.flatMap((g) => g.agents).find((a) => a.agentId === pane)
      ?.branch,
  ).toEqual({ parent: "tree", turns: 2, told: false });
}, 60_000);

test("New conversation goes on in a new conversation of the agent's harness", async () => {
  const before = (await agentView("again"))?.record.conversation?.value;
  expect(before).toBeTruthy();
  expect((await post("api/agents/box/again/clear", {})).status).toBe(200);
  await waitFor(async () => {
    const now = (await agentView("again"))?.record.conversation?.value;
    return !!now && now !== before;
  }, "the new conversation");
  // A closed agent waits for its resume, unchanged.
  expect((await post("api/agents/box/unread/clear", {})).status).toBe(404);
}, 60_000);

test("a harness switch moves a fake agent to another profile through the routes, and back after its compaction", async () => {
  const conversation = crypto.randomUUID();
  await claudeTranscript(root, "fake-a", conversation);
  started.push("switched");
  await ama(
    [
      "agent",
      "start",
      "--id",
      "switched",
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
      "--continue",
      conversation,
    ],
    JSON.stringify({ harness: "fake", ...claudeFake(root, "fake-a") }),
  );
  await waitFor(
    async () =>
      (await agentView("switched"))?.record.conversation?.value ===
      conversation,
    "the agent's conversation",
  );
  const base = "api/agents/box/switched";
  const plan = await get<SwitchPlan>(
    `${base}/harness?profile=fake-b&model=quick&effort=high`,
  );
  expect(plan).toMatchObject({
    counts: { prompts: 1, replies: 1, calls: 0 },
    window: null,
    tooLarge: false,
    canCompact: true,
    background: [],
    // The fake harness has no permission modes.
    permissionMode: null,
    empty: false,
    refused: null,
  });
  expect(plan.estimate).toBeGreaterThan(0);

  const pick = { profile: "fake-b", model: "quick", effort: "high" };
  const body = { ...pick, conversation, id: crypto.randomUUID() };
  const res = await post(`${base}/harness`, body);
  expect(await res.json()).toEqual({ ok: true });
  await waitFor(
    async () =>
      (await agentView("switched"))?.record.runner.profile === "fake-b",
    "the switch",
  );
  // A resend after the switch gets the first answer, and switches nothing more.
  expect(await (await post(`${base}/harness`, body)).json()).toEqual({
    ok: true,
  });
  const switched = (await agentView("switched"))?.record;
  expect(switched?.runner).toMatchObject({ model: "quick", effort: "high" });
  expect(
    (switched?.conversation as Conversation | undefined)?.earlier?.map(
      (s) => s.profile,
    ),
  ).toEqual(["fake-a"]);
  // The page reads the chain: the newest stint starts at the switch's
  // divider, and the first stint's prompt and reply come as the older page.
  const chain = await wholeConversation(base);
  expect(chain.pages).toBe(2);
  expect(chain.entries.map((e) => e.kind)).toEqual([
    "prompt",
    "reply",
    "divider",
  ]);
  expect(chain.entries[1]).toMatchObject({ text: "Teal." });
  expect(chain.entries[2]).toMatchObject({
    label: expect.stringMatching(/^Switched from /),
  });
  expect(chain.stints?.map((s) => s.model)).toEqual([null, "quick"]);
  // The conversation that the page shows is no longer the agent's.
  const old = await post(`${base}/harness`, {
    ...pick,
    profile: "fake-a",
    conversation,
  });
  expect(old.status).toBe(409);

  // Back with Compact first: the fake ends its /compact turn at once.
  const now = switched?.conversation?.value;
  const compact = await post(`${base}/harness`, {
    profile: "fake-a",
    model: "slow",
    effort: null,
    conversation: now,
    compact: true,
    id: crypto.randomUUID(),
  });
  expect(await compact.json()).toEqual({ ok: true, compacting: true });
  await waitFor(async () => {
    const view = await agentView("switched");
    return view?.record.runner.profile === "fake-a" && !view.harnessSwitch;
  }, "the switch after the compaction");
  const back = (await agentView("switched"))?.record;
  expect(
    (back?.conversation as Conversation | undefined)?.earlier?.map(
      (s) => s.profile,
    ),
  ).toEqual(["fake-a", "fake-b"]);
  expect(back?.runner.turns).toBe(1);
  expect(await ama(["agent", "log", "switched"])).toContain("got: /compact");
  // A chain of three stints, each on a page of its own.
  const three = await wholeConversation(base);
  expect(three.pages).toBe(3);
  expect(three.entries.map((e) => e.kind)).toEqual([
    "prompt",
    "reply",
    "divider",
    "divider",
  ]);
  expect(three.stints?.map((s) => s.model)).toEqual([null, "quick", "slow"]);
}, 60_000);

test("a harness switch of a new fake agent, which holds nothing yet, starts the next profile new", async () => {
  await start("empty", "w1");
  await waitFor(
    async () => !!(await agentView("empty"))?.record.conversation,
    "the agent's conversation",
  );
  const base = "api/agents/box/empty";
  expect(
    await get<SwitchPlan>(
      `${base}/harness?profile=fake-b&model=quick&effort=high`,
    ),
  ).toMatchObject({
    counts: { prompts: 0, replies: 0, calls: 0 },
    estimate: 0,
    empty: true,
    refused: null,
  });
  const conversation = (await agentView("empty"))?.record.conversation?.value;
  const res = await post(`${base}/harness`, {
    profile: "fake-b",
    model: "quick",
    effort: "high",
    conversation,
    id: crypto.randomUUID(),
  });
  expect(await res.json()).toEqual({ ok: true });
  await waitFor(
    async () => (await agentView("empty"))?.record.runner.profile === "fake-b",
    "the switch",
  );
  const after = (await agentView("empty"))?.record.conversation as
    | Conversation
    | undefined;
  expect(after?.value).not.toBe(conversation);
  expect(after).not.toHaveProperty("marker");
  expect(after).not.toHaveProperty("earlier");
}, 60_000);

/**
 * The agent's conversation as the page reads it, from the newest page back
 * to its start, with the stints that the newest page names.
 */
async function wholeConversation(base: string) {
  const newest = await get<OlderPage>(`${base}/conversation`);
  const entries = [...newest.entries];
  let pages = 1;
  for (let before = newest.before; before !== null; pages++) {
    if (pages > 10) throw new Error("the conversation has no start");
    const page = await get<OlderPage>(`${base}/conversation?before=${before}`);
    entries.unshift(...page.entries);
    before = page.before;
  }
  return { entries, pages, stints: newest.stints };
}

test("the palette and resume-after-restart resume the agents that a reboot closed", async () => {
  // A faked boot ID, for the checks and for the dashboard's machine client,
  // which runs ama with the server's environment.
  const reboot = (n: number) => {
    env.AMA_BOOT_ID = `ama-test-${process.pid}-boot${n}`;
    process.env.AMA_BOOT_ID = env.AMA_BOOT_ID;
  };
  const kill = async (id: string) => {
    await killUnit(session, id, env);
    // As after the kill above: a resume after a boot takes only the agents
    // that read as closed.
    await waitFor(
      async () => JSON.parse(await ama(["agent", "get", id])).closed,
      "the runner's death",
    );
  };
  try {
    reboot(1);
    await start("rebooted", "w1");
    await kill("rebooted");

    // The palette's resume, after the reboot. The agent that died before
    // (the closed list's check) died before this boot too.
    reboot(2);
    const answer = await post("api/resume-after-restart", {});
    expect(answer.status).toBe(200);
    const { machines } = (await answer.json()) as {
      machines: { label: string; resumed: string[]; error: string | null }[];
    };
    expect(machines).toMatchObject([{ label: "box", error: null }]);
    expect(machines[0]?.resumed).toContain("rebooted");
    await waitFor(
      async () => (await status("rebooted")) === "idle",
      "the resumed agent",
    );

    // With resume-after-restart on, the next dashboard resumes by itself.
    await kill("rebooted");
    reboot(3);
    await dashboard?.stop();
    const config = join(root, "config.yaml");
    await writeFile(
      config,
      `${await Bun.file(config).text()}resume-after-restart: true\n`,
    );
    dashboard = await openDashboard();
    await waitFor(
      async () => (await status("rebooted")) === "idle",
      "the automatic resume",
    );
    const record = JSON.parse(await ama(["agent", "get", "rebooted"]));
    expect(record.run.bootId).toBe(env.AMA_BOOT_ID);
  } finally {
    delete env.AMA_BOOT_ID;
    delete process.env.AMA_BOOT_ID;
  }
}, 60_000);

test("an older runner's agent shows, offers Restart, and moves to the current code; a record that the watch cannot read shows on the machine", async () => {
  // It starts the older runner with systemd-run.
  if (process.platform !== "linux") return;
  await start("old", "w1");
  await ama(["agent", "close", "old"]);
  await waitFor(async () => !(await agentView("old")), "the close");
  // The record shows the close before the runner's unit ends, and the older
  // runner takes the unit's name.
  await waitFor(
    async () => (await unitState(session, "old", env)) === "inactive",
    "the end of the unit",
  );
  // An older runner opens the agent again, as its unit.
  const unit = Bun.spawn(
    [
      "systemd-run",
      "--user",
      "--collect",
      "--quiet",
      `--unit=${unitName(session, "old")}`,
      `--setenv=AMA_STATE_DIR=${env.AMA_STATE_DIR}`,
      `--setenv=AMA_RUNTIME_DIR=${env.AMA_RUNTIME_DIR}`,
      process.execPath,
      OLD_RUNNER,
      "old",
      session,
    ],
    { env },
  );
  expect(await unit.exited).toBe(0);

  // Reads work, and the row says that the runner is older.
  await waitFor(async () => (await status("old")) === "idle", "the old runner");
  expect((await agentView("old"))?.restart).toContain(
    "older than the dashboard",
  );
  // A request that the runner does not know offers Restart.
  const sent = await post("api/agents/box/old/prompt", {
    id: "old1",
    at: Date.now(),
    text: "hello",
  });
  expect(sent.status).toBe(409);
  expect((await sent.json()).error).toContain("older than this action");
  expect((await agentView("old"))?.restart).toBe(
    "Its runner is too old for an action.",
  );
  // Restart does not need the old runner's requests.
  expect((await post("api/agents/box/old/restart", {})).status).toBe(200);
  await waitFor(
    async () => (await agentView("old"))?.record.runner?.proto === PROTO,
    "the current runner",
  );
  expect((await agentView("old"))?.restart).toBeNull();

  // A record that this ama cannot read shows on the machine until it goes.
  const broken = join(
    env.AMA_STATE_DIR as string,
    "sessions",
    session,
    "agents",
    "broken",
  );
  await mkdir(broken);
  await writeFile(
    join(broken, "agent.json"),
    JSON.stringify({ proto: PROTO + 1 }),
  );
  const machineError = async () =>
    (await get<State>("api/state")).targets[0]?.error ?? null;
  await waitFor(
    async () =>
      (await machineError())?.includes(
        "cannot read the record of the agent broken",
      ) ?? false,
    "the unreadable record",
  );
  await rm(broken, { recursive: true });
  await waitFor(async () => (await machineError()) === null, "its end");
}, 60_000);

test("an agent whose harness died in a turn names the turn and the call in the closed list", async () => {
  await start("cut-reply", "w1");
  await start("cut-call", "w1");
  await ama(["agent", "prompt", "cut-reply", "exit KILL"]);
  await ama(["agent", "prompt", "cut-call", "exit KILL make deploy"]);
  const cutOff = async (name: string) =>
    (await get<ClosedAgentsJson>("api/closed")).entries.find(
      (e) => e.name === name,
    )?.cutOff;
  await waitFor(
    async () =>
      (await cutOff("agent cut-reply")) !== undefined &&
      (await cutOff("agent cut-call")) !== undefined,
    "the deaths in the closed list",
  );
  expect(await cutOff("agent cut-reply")).toEqual({ call: null });
  expect(await cutOff("agent cut-call")).toEqual({
    call: { tool: "Bash", title: "make deploy", harnessId: "fake-1" },
  });
}, 60_000);

test("labels, pins, status, silences, closed meta, and backfill sync across two independent dashboards", async () => {
  await start("shared", "w1", ["--label", "init-tag"]);
  await waitFor(
    async () =>
      (await agentView("shared"))?.labels.includes("init-tag") ?? false,
    "initial --label on dashboard 1",
  );

  // Mutate labels, workspace label, pin, and silence on dashboard 1
  expect(
    (await post("api/agents/box/shared/labels", { add: ["urgent"] })).status,
  ).toBe(200);
  expect(
    (await post("api/workspaces/box/w1/labels", { add: ["ws-shared"] })).status,
  ).toBe(200);
  expect(
    (
      await post("api/agents/box/shared/pins", {
        action: "pin",
        block: "10.0.abc1",
        title: "Keep",
      })
    ).status,
  ).toBe(200);
  expect(
    (await post("api/agents/box/shared/status", { status: "silenced" })).status,
  ).toBe(200);

  // Start a brand-new second dashboard with a fresh empty stateDir
  const dash2 = await openDashboard(join(root, "dashboard-2"));
  const get2 = async <T>(path: string): Promise<T> => {
    const res = await fetch(new URL(path, dash2.url));
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json() as Promise<T>;
  };
  const post2 = (path: string, body: unknown) => {
    const url = new URL(path, dash2.url);
    return fetch(url, {
      method: "POST",
      headers: { origin: url.origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  };
  const view2 = async (id: string) =>
    (await get2<State>("api/state")).targets[0]?.agents.find(
      (a) => a.record.id === id,
    );
  try {
    await waitFor(async () => {
      const a = await view2("shared");
      return Boolean(
        a?.labels.includes("init-tag") &&
          a.labels.includes("urgent") &&
          a.pins.length === 1 &&
          a.silenced === true,
      );
    }, "dashboard 2 sees all metadata from machine");

    const ws2 = (await get2<State>("api/state")).targets[0]?.workspaces.find(
      (w) => w.id === "w1",
    );
    expect(ws2?.labels).toContain("ws-shared");

    // Mutate from dashboard 2: unsilence + rename label -> dashboard 1 sees it live
    expect((await post2("api/unsilence", {})).status).toBe(200);
    expect(
      (await post2("api/labels/rename", { from: "urgent", to: "p0" })).status,
    ).toBe(200);
    await waitFor(async () => {
      const a = await agentView("shared");
      return (
        a !== undefined &&
        a.silenced === false &&
        a.labels.includes("p0") &&
        !a.labels.includes("urgent")
      );
    }, "dashboard 1 receives unsilence and label rename live");

    // Close the agent -> both dashboards see closed labels + pins, and closed pin edit syncs live
    expect((await post("api/agents/box/shared/close", {})).status).toBe(200);
    const closedEntry2 = async () =>
      (await get2<ClosedAgentsJson>("api/closed")).entries.find(
        (e) => e.agentId === "shared",
      );
    await waitFor(async () => {
      const e = await closedEntry2();
      return Boolean(
        e?.labels.includes("init-tag") &&
          e.labels.includes("p0") &&
          e.labels.includes("ws-shared") &&
          e.pins.length === 1,
      );
    }, "dashboard 2 sees closed agent metadata");

    // Unpin on closed agent from dashboard 1 -> dashboard 2 sees it removed live
    expect(
      (
        await post("api/agents/box/shared/pins", {
          action: "unpin",
          block: "10.0.abc1",
        })
      ).status,
    ).toBe(200);
    await waitFor(
      async () => ((await closedEntry2())?.pins.length ?? -1) === 0,
      "dashboard 2 receives closed agent unpin live",
    );
  } finally {
    await dash2.stop();
  }

  // Legacy backfill test: start an agent without meta.json, seed legacy summaries.json on dashboard 3
  await start("legacy-a", "w1");
  await waitFor(async () => (await status("legacy-a")) === "idle", "legacy-a");
  const dash3Dir = join(root, "dashboard-3");
  await mkdir(dash3Dir, { recursive: true });
  await writeFile(
    join(dash3Dir, "summaries.json"),
    JSON.stringify({
      summaries: {},
      lines: {},
      manualStatuses: { "local legacy-a": "needs_you" },
      silences: {},
      labels: { "local legacy-a": ["from-legacy"] },
      removedLabels: {},
      pins: {},
    }),
  );
  const dash3 = await openDashboard(dash3Dir);
  try {
    // Dashboard 1 (already running) sees the backfilled metadata appear live from the machine!
    await waitFor(async () => {
      const a = await agentView("legacy-a");
      return Boolean(
        a?.labels.includes("from-legacy") && a.manualStatus === "needs_you",
      );
    }, "legacy backfill propagated to dashboard 1");

    // Dashboard 3 cleared migrated keys from its summaries.json
    await waitFor(async () => {
      const saved = JSON.parse(
        await readFile(join(dash3Dir, "summaries.json"), "utf8"),
      );
      return Object.keys(saved.labels).length === 0;
    }, "dashboard 3 pruned migrated keys from summaries.json");
  } finally {
    await dash3.stop();
  }
}, 60_000);
