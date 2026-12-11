// Keyboard check of machine selection when creating workspaces, agents,
// scratch agents, and resuming sessions by ID, in headless Chrome against
// two fake machines: local and a stand-in remote machine `worker`.
// Run with `just keys ./test/keys-machines.ts`.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Target } from "../src/server/machine.ts";
import type { AgentView } from "../src/server/state.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  isOpen,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  WATCH_MS,
  waitFor,
} from "./fake-session.ts";

const localSession = fakeSession("keys-machines-local");
const remoteSession = fakeSession("keys-machines-remote");

setDefaultTimeout(CHECK_MS);

const MAIN = new URL("../src/main.ts", import.meta.url).pathname;

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let remoteHome = "";
let remoteProj = "";
let localProj = "";

const CONFIG_FILE = join(localSession.dir, "config.yaml");

const targetState = async (id: string) => {
  const state = (await (await fetch(new URL("api/state", base))).json()) as {
    targets: {
      id: string;
      workspaces: { id: string; label: string }[];
      agents: AgentView[];
    }[];
  };
  return (
    state.targets.find((t) => t.id === id) ?? {
      id,
      workspaces: [],
      agents: [],
    }
  );
};

beforeAll(async () => {
  localSession.start();
  localProj = join(localSession.dir, "local-proj");
  mkdirSync(localProj, { recursive: true });
  await localSession.workspace("frontend", "frontend", localProj);
  await localSession.agent("local-a", "frontend", { folder: localProj });

  // Fake remote machine `worker`: its own HOME, state dir, runtime dir, and
  // an `ama` shim on PATH so `amaCommand` and `runScript` stay isolated.
  remoteHome = join(remoteSession.dir, "home");
  remoteProj = join(remoteHome, "remote-proj");
  const remoteBin = join(remoteSession.dir, "bin");
  mkdirSync(remoteProj, { recursive: true });
  mkdirSync(remoteBin, { recursive: true });
  const amaShim = join(remoteBin, "ama");
  writeFileSync(
    amaShim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(MAIN)} "$@"\n`,
  );
  chmodSync(amaShim, 0o755);

  await remoteSession.workspace("ops", "ops", remoteProj);
  await remoteSession.agent("worker-a", "ops", { folder: remoteProj });

  const remoteTarget: Target = {
    id: "worker",
    label: "worker",
    session: remoteSession.name,
    ssh: [
      "env",
      `HOME=${remoteHome}`,
      `AMA_STATE_DIR=${join(remoteSession.dir, "ama-state")}`,
      `AMA_RUNTIME_DIR=${join(remoteSession.dir, "ama-run")}`,
      `AMA_WATCH_MS=${WATCH_MS}`,
      `PATH=${remoteBin}:${process.env.PATH ?? ""}`,
    ],
  };

  await Bun.write(
    CONFIG_FILE,
    `profiles:\n  claude: ${fakeConfigProfile()}\n  codex: ${fakeConfigProfile()}\n  pi: ${fakeConfigProfile()}\n`,
  );

  dashboard = await startTestDashboard(localSession, 0, [remoteTarget]);
  base = dashboard.url.href;
  const view = async () =>
    (await (await fetch(new URL("api/agents", base))).json()) as AgentsJson;
  await waitFor(
    async () => (await view()).total === 2,
    "both local and worker agents",
  );
  await startChrome(join(localSession.dir, "chrome"), dashboard.url.origin);
}, 60_000);

beforeEach(async () => {
  await load(base);
  await until(
    `document.querySelectorAll('#rows tr[data-key^="agent "]').length >= 2`,
  );
});

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await remoteSession.stop();
  await localSession.stop();
}, 30_000);

const setSelect = (id: string, value: string) =>
  js(`(() => {
    const el = document.getElementById(${JSON.stringify(id)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);

test("A lets Robert choose the machine, updates folder and completions, and creates the workspace on that machine", async () => {
  // Select the local agent row first.
  await js(
    `document.querySelector('#rows tr[data-key="agent local/local-a"]').click()`,
  );
  await press("A");
  await until(`document.getElementById("start-dialog").open`);
  expect(
    await js<boolean>(`document.getElementById("start-machine-field").hidden`),
  ).toBe(false);
  expect(
    await js<boolean>(
      `document.getElementById("start-workspace-pick-field").hidden`,
    ),
  ).toBe(true);
  // Focus stays on Workspace name so typing works immediately.
  expect(await js<string>("document.activeElement.id")).toBe("start-workspace");
  expect(
    await js<string>(`document.getElementById("start-machine").value`),
  ).toBe("local");
  expect(
    await js<string>(`document.getElementById("start-folder").value`),
  ).toBe(realpathSync(localProj));

  // Focusing Machine and pressing p does not click the pi profile button.
  await js(`document.getElementById("start-machine").focus()`);
  await press("p");
  expect(await isOpen("start-dialog")).toBe(true);

  // Switching to worker resets an unedited folder to ~ and updates where.
  await setSelect("start-machine", "worker");
  expect(await text("#start-where")).toBe("On worker, at the end.");
  expect(
    await js<string>(`document.getElementById("start-folder").value`),
  ).toBe("~");
  // Switching back to local restores the selected row's folder and placement.
  await setSelect("start-machine", "local");
  expect(await text("#start-where")).toContain('after workspace "frontend"');
  expect(
    await js<string>(`document.getElementById("start-folder").value`),
  ).toBe(realpathSync(localProj));

  // Switch to worker again, verify folder completion lists worker's home folder,
  // and start a new workspace there.
  await setSelect("start-machine", "worker");
  const folder = `document.getElementById("start-folder")`;
  const list = `document.querySelector("#start-dialog .completion")`;
  await js(`${folder}.focus(); ${folder}.select()`);
  await js(`document.execCommand("insertText", false, "~/remote")`);
  await until(
    `!${list}.hidden && ${list}.textContent.includes("~/remote-proj/")`,
  );
  await press("RET");
  expect(await js<string>(`${folder}.value`)).toBe("~/remote-proj/");
  expect(await isOpen("start-dialog")).toBe(true);

  await js(`document.getElementById("start-workspace").focus()`);
  await type("remote-ws");
  await press("RET");

  await waitFor(
    async () =>
      (await targetState("worker")).workspaces.some(
        (w) => w.label === "remote-ws",
      ),
    "new workspace on worker",
  );
  const { workspaces, agents } = await targetState("worker");
  const created = workspaces.find((w) => w.label === "remote-ws");
  const started = agents.find((a) => a.record.workspaceId === created?.id);
  expect(started?.record.cwd).toBe(realpathSync(remoteProj));
  await remoteSession.ama(["agent", "close", started?.record.id ?? ""]);
  await waitFor(
    async () =>
      !(await targetState("worker")).agents.some(
        (a) => a.record.id === started?.record.id,
      ),
    "closed remote-ws agent gone",
  );
});

test("a lets Robert switch machine and workspace, or pick New workspace… on another machine", async () => {
  await js(
    `document.querySelector('#rows tr[data-key="agent local/local-a"]').click()`,
  );
  await press("a");
  await until(`document.getElementById("start-dialog").open`);
  expect(
    await js<boolean>(`document.getElementById("start-machine-field").hidden`),
  ).toBe(false);
  expect(
    await js<boolean>(
      `document.getElementById("start-workspace-pick-field").hidden`,
    ),
  ).toBe(false);
  expect(await js<string>("document.activeElement.id")).toBe("start-tab");

  // Switch to worker: workspace list updates to worker's workspaces + New workspace….
  await setSelect("start-machine", "worker");
  const options = await js<string[]>(
    `[...document.getElementById("start-workspace-pick").options].map((o) => o.textContent)`,
  );
  expect(options).toContain("ops");
  expect(options.at(-1)).toBe("New workspace…");
  expect(
    await js<string>(`document.getElementById("start-workspace-pick").value`),
  ).toBe("ops");
  expect(await text("#start-where")).toBe('In workspace "ops" on worker.');
  expect(
    await js<string>(`document.getElementById("start-folder").value`),
  ).toBe(realpathSync(remoteProj));

  // Picking New workspace… shows the Workspace name field.
  await setSelect("start-workspace-pick", "");
  expect(
    await js<boolean>(
      `document.getElementById("start-workspace-field").hidden`,
    ),
  ).toBe(false);
  expect(await text("#start-title")).toBe("Start an agent in a new workspace");

  // Switch back to ops and start an agent there.
  await setSelect("start-workspace-pick", "ops");
  expect(
    await js<boolean>(
      `document.getElementById("start-workspace-field").hidden`,
    ),
  ).toBe(true);
  await js(`document.getElementById("start-tab").focus()`);
  await type("second-worker");
  await press("RET");

  await waitFor(
    async () =>
      (await targetState("worker")).agents.some(
        (a) => a.record.name === "second-worker",
      ),
    "new agent in worker's ops workspace",
  );
  const started = (await targetState("worker")).agents.find(
    (a) => a.record.name === "second-worker",
  );
  expect(started?.record.workspaceId).toBe("ops");
  await remoteSession.ama(["agent", "close", started?.record.id ?? ""]);
  await waitFor(
    async () =>
      !(await targetState("worker")).agents.some(
        (a) => a.record.id === started?.record.id,
      ),
    "closed second-worker gone",
  );
});

test("with no row selected and a machine filter active, a and A default to that machine", async () => {
  await press("M-x");
  await type("view-machine-worker");
  await press("RET");
  await until(
    `location.search.includes("machine=worker") && document.querySelectorAll('#rows tr[data-key^="agent "]').length === 1`,
  );
  await press("a");
  await until(`document.getElementById("start-dialog").open`);
  expect(
    await js<string>(`document.getElementById("start-machine").value`),
  ).toBe("worker");
  expect(
    await js<string>(`document.getElementById("start-workspace-pick").value`),
  ).toBe("ops");
  await press("C-g");
  expect(await isOpen("start-dialog")).toBe(false);

  await press("A");
  await until(`document.getElementById("start-dialog").open`);
  expect(
    await js<string>(`document.getElementById("start-machine").value`),
  ).toBe("worker");
  await press("C-g");
});

test("Start scratch agent and Resume a session by its ID offer every machine", async () => {
  // Resume a session by its ID lists every machine for the typed ID.
  await press("M-x");
  await type("agent-resume-by-id");
  await press("RET");
  await until(`document.getElementById("palette").open`);
  await type("sess-123");
  const resumeItems = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((el) => el.textContent)`,
  );
  expect(resumeItems).toEqual([
    "Resume sess-123 on local",
    "Resume sess-123 on worker",
  ]);
  await press("C-g");

  // Start scratch agent asks for the machine, then the profile, and starts on worker.
  await press("M-x");
  await type("start scratch agent");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder.includes("machine")`,
  );
  await type("worker");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder.includes("profile")`,
  );
  await press("RET");

  await waitFor(
    async () =>
      (await targetState("worker")).workspaces.some(
        (w) => w.label === "*scratch*",
      ),
    "scratch workspace on worker",
  );
  const scratchAgent = (await targetState("worker")).agents.find((a) =>
    a.record.cwd?.startsWith(join(remoteHome, ".cache/all-my-agents/scratch/")),
  );
  expect(scratchAgent).toBeDefined();
  await remoteSession.ama(["agent", "close", scratchAgent?.record.id ?? ""]);
});

test("Start meta agent asks for the machine and starts in a worktree of that machine's repo", async () => {
  // The repo sits at meta-repo's place under worker's home folder; the
  // local path stays unmade.
  const name = `${remoteSession.name}-app`;
  const repo = join(remoteHome, name);
  mkdirSync(repo);
  const git = (...args: string[]) =>
    Bun.$`git -C ${repo} ${args}`
      .env({
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "keys",
        GIT_AUTHOR_EMAIL: "keys@check",
        GIT_COMMITTER_NAME: "keys",
        GIT_COMMITTER_EMAIL: "keys@check",
      })
      .quiet();
  await git("init", "--quiet", "--initial-branch=main");
  await git("commit", "--quiet", "--allow-empty", "-m", "first");
  await git("branch", "live");
  const profiles = `profiles:\n  claude: ${fakeConfigProfile()}\n  codex: ${fakeConfigProfile()}\n  pi: ${fakeConfigProfile()}\n`;
  await Bun.write(
    CONFIG_FILE,
    `${profiles}  meta: ${fakeConfigProfile()}\nmeta-repo: ${join(homedir(), name)}\n`,
  );
  try {
    await waitFor(async () => {
      await press("M-x");
      await type("start meta agent");
      const shown = await js<boolean>(
        `[...document.querySelectorAll("#palette-list li")].some((li) => li.checkVisibility() && li.textContent.includes("Start meta agent"))`,
      );
      await press("C-g");
      return shown;
    }, "Start meta agent in the palette");
    await press("M-x");
    await type("start meta agent");
    await press("RET");
    await until(
      `document.getElementById("palette-input").placeholder.includes("machine")`,
    );
    await type("worker");
    await press("RET");
    await waitFor(
      async () =>
        (await js<string>("location.pathname")).startsWith("/agents/worker/"),
      "the meta agent's conversation page",
      25_000,
    );
    const started = decodeURIComponent(
      (await js<string>("location.pathname")).split("/").at(-1) ?? "",
    );
    const agent = (await targetState("worker")).agents.find(
      (a) => a.record.id === started,
    );
    expect(agent?.record.cwd).toBe(`${repo}.meta-${started}`);
    expect(agent?.record.runner?.profile).toBe("meta");
    await remoteSession.ama(["agent", "close", started]);
  } finally {
    await Bun.write(CONFIG_FILE, profiles);
  }
});
