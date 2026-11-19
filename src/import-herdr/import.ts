// `ama import-herdr`: the one-time import of the cutover day (RUNTIME.org,
// S7.3). It turns the agents of this machine's Herdr session into closed
// agents of the ama session of the same name, which Resume brings back, and
// moves a dashboard's saved state from the Herdr agents and workspaces onto
// them. `ama import-herdr config` prints config.yaml converted (config.ts).
// The cutover deletes this folder after its use.
//
// An imported agent's ID comes from its conversation, and a workspace's from
// Herdr's workspace ID. So the import on each machine and the move in each
// dashboard agree without knowing of each other, and a second run finds
// everything in place and changes nothing.

import { createHash } from "node:crypto";
import { cp, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { type ModelSetting, readModel } from "../conversation/model.ts";
import {
  errorMessage,
  type HerdrAgent,
  type LayoutSnapshot,
  snapshot,
  type Target,
} from "../herdr/client.ts";
import {
  localTarget,
  savedMachineTargets,
  sshTarget,
} from "../herdr/targets.ts";
import {
  agentDir,
  configFile,
  type Env,
  sessionName,
  sessionPaths,
} from "../runner/paths.ts";
import type { ProfileConfig } from "../runner/profiles.ts";
import {
  type AgentRecord,
  type Harness,
  PROTO,
  RECORD,
  type Workspace,
  writeRecord,
  writeWhole,
  writeWorkspace,
} from "../runner/record.ts";
import { readConfig } from "../server/config.ts";
import { savedFile } from "../server/saved.ts";
import { isSubAgentTab, lineKey, summaryKey } from "../server/state.ts";
import { convertConfig } from "./config.ts";

const USAGE = `Usage:
  ama import-herdr [--session NAME] [--state-dir DIR] [--dry-run]
  ama import-herdr config [--config FILE]

The first form turns the agents of this machine's Herdr session NAME into
closed agents of the ama session NAME: one record for each agent with a
conversation of Claude Code, Codex, or Pi, and one workspace file for each
Herdr workspace. The session is NAME, or $AMA_SESSION, or else default.

With --state-dir, it also moves the saved state of the dashboard in DIR:
each agent's summary, labels, silence, and status set by hand, and each
workspace's labels and summary line, from the Herdr agents and workspaces
of this machine and of Herdr's machine list onto the imported ones. It
copies DIR next to it first. Stop that dashboard before, since it saves its
own state over the moves. The closed list stays as it is.

A second run changes nothing. --dry-run prints what a run would write.

The second form prints herdr-dashboard's config.yaml converted: FILE, by
default ~/.config/herdr-dashboard/config.yaml. agent-commands become
profiles, and Herdr's machine list becomes machines. It writes nothing.`;

const HARNESSES: readonly Harness[] = ["claude", "codex", "pi"];

/** A Herdr agent that the import turns into a record. */
export interface Imported {
  agent: HerdrAgent & {
    agent_session: NonNullable<HerdrAgent["agent_session"]>;
  };
  id: string;
  harness: Harness;
  name: string;
  cwd: string;
  /** The imported workspace's ID. */
  workspace: string;
  parent: string | null;
}

/** An agent's ID, from its conversation. */
export const agentId = (conversation: string) => hash(`agent ${conversation}`);
/** A workspace's ID, from Herdr's workspace ID. */
export const workspaceId = (herdrId: string) => hash(`workspace ${herdrId}`);
const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

/**
 * The snapshot's agents that the import turns into records, in Herdr's
 * order, and the others with the reason. A sub-agent's tab names no parent,
 * so its parent is the one other agent of its workspace, if there is one.
 */
export function importable(snap: LayoutSnapshot): {
  agents: Imported[];
  skipped: { agent: HerdrAgent; reason: string }[];
} {
  const tabs = new Map(snap.tabs.map((t) => [t.tab_id, t.label]));
  const agents: Imported[] = [];
  const skipped: { agent: HerdrAgent; reason: string }[] = [];
  const subAgents = new Set<Imported>();
  for (const agent of snap.agents) {
    const { agent_session: session, cwd } = agent;
    const skip = (reason: string) => skipped.push({ agent, reason });
    if (!session) {
      skip("it has no conversation");
      continue;
    }
    const harness = session.agent as Harness;
    if (!HARNESSES.includes(harness)) {
      skip(`no runner runs ${harness}`);
      continue;
    }
    if (!cwd) {
      skip("it has no folder");
      continue;
    }
    const taken = agents.find(
      (a) => a.agent.agent_session.value === session.value,
    );
    if (taken) {
      skip(`"${taken.name}" holds the same conversation`);
      continue;
    }
    const tab = tabs.get(agent.tab_id) || agent.name || basename(cwd);
    const imported: Imported = {
      agent: { ...agent, agent_session: session },
      id: agentId(session.value),
      harness,
      name: tab,
      cwd,
      workspace: workspaceId(agent.workspace_id),
      parent: null,
    };
    agents.push(imported);
    if (isSubAgentTab(tab)) subAgents.add(imported);
  }
  for (const sub of subAgents) {
    const others = agents.filter(
      (a) => a.workspace === sub.workspace && !subAgents.has(a),
    );
    if (others.length === 1) sub.parent = others[0]?.id ?? null;
  }
  return { agents, skipped };
}

/**
 * Herdr's workspaces in its order, each with the folder of its first pane.
 * The import writes them all, also those without an agent, so that a move
 * can pick them.
 */
export function workspacesOf(snap: LayoutSnapshot): Workspace[] {
  const panes = snap.panes as { workspace_id?: string; cwd?: string }[];
  return [...snap.workspaces]
    .sort((a, b) => a.number - b.number)
    .map((w) => ({
      id: workspaceId(w.workspace_id),
      name: w.label,
      folder:
        panes.find((p) => p.workspace_id === w.workspace_id && p.cwd)?.cwd ??
        "/",
      order: w.number,
    }));
}

/** The closed record of an imported agent, which never had a runner. */
export function recordOf(
  item: Imported,
  workspace: Workspace,
  session: string,
  profile: ProfileConfig & { name: string },
  model: ModelSetting,
  now: number,
): AgentRecord {
  const { source, agent, kind, value } = item.agent.agent_session;
  return {
    proto: PROTO,
    rev: 0,
    id: item.id,
    session,
    harness: item.harness,
    profile: {
      name: profile.name,
      command: profile.command,
      args: profile.args,
      env: profile.env,
    },
    cwd: item.cwd,
    name: item.name,
    workspace: {
      id: workspace.id,
      name: workspace.name,
      folder: workspace.folder,
    },
    parent: item.parent,
    createdAt: now,
    // Resume goes on with them, as Resume in Herdr did.
    model: model.model,
    effort: model.effort,
    permissionMode: profile.permissionMode,
    // Herdr's agents ran with the harness's default config folder, which
    // the readers take for an empty one.
    conversation: { source, agent, kind, value, configDir: "" },
    activity: "closed",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 0,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: {
      at: now,
      by: "import",
      reason: "imported from Herdr",
      turn: false,
      call: null,
    },
  };
}

/** The saved state's maps that hang on an agent, and those that hang on a workspace. */
const AGENT_MAPS = [
  "summaries",
  "labels",
  "silences",
  "manualStatuses",
  "removedLabels",
];
const WORKSPACE_MAPS = ["lines", "labels"];
type SavedMaps = Record<string, Record<string, Record<string, unknown>>>;

/**
 * Moves the saved state of the snapshot's imported agents and workspaces
 * from the keys of the Herdr target `from` onto those of the machine `to`,
 * in place, and returns what moved, one line per agent or workspace. Keys of
 * agents that Herdr no longer lists stay, as they were.
 */
export function moveSaved(
  saved: SavedMaps,
  from: string,
  to: string,
  snap: LayoutSnapshot,
): string[] {
  const moved: string[] = [];
  /** Moves the key in each of the maps that hold it, and returns those. */
  const move = (maps: string[], old: string, key: string, what: string) => {
    const names = maps.filter((m) => saved[m]?.[old] !== undefined);
    for (const m of names) {
      const map = saved[m] as Record<string, Record<string, unknown>>;
      map[key] = map[old] as Record<string, unknown>;
      delete map[old];
    }
    if (names.length) {
      moved.push(`${what} ${old} -> ${key}: ${names.join(", ")}`);
    }
    return names;
  };
  for (const item of importable(snap).agents) {
    // summaryKey gives a runner's agent "<machine> <agent ID>".
    const key = `${to} ${item.id}`;
    const names = move(
      AGENT_MAPS,
      summaryKey(from, item.agent),
      key,
      `agent "${item.name}"`,
    );
    // The record's status count starts at 0 (isOutdated, silenceHolds), and
    // a summary names its conversation.
    const summary = saved.summaries?.[key];
    if (summary && names.includes("summaries")) {
      summary.conversation = item.agent.agent_session.value;
      summary.stateChangeSeq = 0;
    }
    const silence = saved.silences?.[key];
    if (silence && names.includes("silences")) silence.stateChangeSeq = 0;
  }
  for (const w of snap.workspaces) {
    move(
      WORKSPACE_MAPS,
      lineKey(from, w.workspace_id),
      lineKey(to, workspaceId(w.workspace_id)),
      `workspace "${w.label}"`,
    );
  }
  return moved;
}

interface Options {
  session: string;
  env: Env;
  /** The dashboard's state folder, or null to leave every dashboard alone. */
  stateDir: string | null;
  dryRun: boolean;
  now: number;
  readModel: (agent: HerdrAgent) => Promise<ModelSetting>;
  print: (line: string) => void;
}

/**
 * Imports the Herdr session of `here` into this machine's ama session, and
 * moves the dashboard's saved state of `here` and of each machine, each
 * under its new machine ID. Returns the number of changes it made, or would
 * make in a dry run.
 */
export async function importAgents(
  here: Target,
  machines: { target: Target; id: string }[],
  options: Options,
): Promise<number> {
  const { session, env, dryRun, print } = options;
  const writes = dryRun ? "would write" : "writes";
  const ownSnapshot = await snapshot(here);
  const { agents, skipped } = importable(ownSnapshot);
  const paths = sessionPaths(session, env);
  const { profiles } = readConfig(configFile(env));
  let changes = 0;

  const workspaces = workspacesOf(ownSnapshot);
  for (const w of workspaces) {
    if (await exists(join(paths.workspaces, `${w.id}.json`))) continue;
    print(`${writes} the workspace ${w.id} "${w.name}" in ${w.folder}`);
    changes++;
    if (dryRun) continue;
    await mkdir(paths.workspaces, { recursive: true, mode: 0o700 });
    await writeWorkspace(paths.workspaces, w);
  }
  for (const { agent, reason } of skipped) {
    print(`skips the pane ${agent.pane_id}: ${reason}`);
  }
  let present = 0;
  for (const item of agents) {
    const dir = agentDir(paths, item.id);
    if (await exists(join(dir, RECORD))) {
      present++;
      continue;
    }
    const profile = profiles[item.harness];
    if (!profile) throw new Error(`config.yaml has no profile ${item.harness}`);
    const workspace = workspaces.find((w) => w.id === item.workspace);
    if (!workspace) throw new Error(`no workspace ${item.agent.workspace_id}`);
    const record = recordOf(
      item,
      workspace,
      session,
      { ...profile, name: item.harness },
      await options.readModel(item.agent),
      options.now,
    );
    print(
      `${writes} the agent ${item.id} "${item.name}" (${item.agent.pane_id}): ${item.harness} ${record.conversation?.value}${record.model ? ` on ${record.model}` : ""}, in ${item.cwd}, workspace "${workspace.name}"${item.parent ? `, sub-agent of ${item.parent}` : ""}`,
    );
    changes++;
    if (dryRun) continue;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeRecord(dir, record);
  }
  print(
    `${here.label}: ${agents.length} agents, ${present} of them imported before, ${skipped.length} skipped, ${workspaces.length} workspaces`,
  );

  if (options.stateDir === null) return changes;
  const file = savedFile(options.stateDir);
  const saved: SavedMaps = JSON.parse(await readFile(file, "utf8"));
  const moved: string[] = [];
  for (const { target, id } of [{ target: here, id: "local" }, ...machines]) {
    let snap: LayoutSnapshot;
    try {
      snap = target === here ? ownSnapshot : await snapshot(target);
    } catch (err) {
      print(
        `cannot read Herdr on ${target.label}, so its saved state stays: ${errorMessage(err)}`,
      );
      continue;
    }
    moved.push(...moveSaved(saved, target.id, id, snap));
  }
  const moves = dryRun ? "would move" : "moves";
  for (const line of moved) print(`${moves} ${line}`);
  print(
    `${options.stateDir}: ${moves} the saved state of ${moved.length} agents and workspaces`,
  );
  if (moved.length === 0 || dryRun) return changes + moved.length;
  const backup = `${options.stateDir}.before-import-${options.now}`;
  await cp(options.stateDir, backup, {
    recursive: true,
    errorOnExist: true,
    force: false,
  });
  print(`copied ${options.stateDir} to ${backup}`);
  await writeWhole(file, saved);
  return changes + moved.length;
}

/** The command `ama import-herdr`. */
export async function importHerdr(args: string[], env: Env): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (err) {
    console.error(`ama import-herdr: ${errorMessage(err)}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (positionals[0] === "config") {
      const machines = await savedMachineTargets();
      // The old dashboard's config.yaml, which keeps its folder.
      const file =
        values.config ??
        join(
          env.XDG_CONFIG_HOME || join(homedir(), ".config"),
          "herdr-dashboard",
          "config.yaml",
        );
      const text = await readFile(file, "utf8").catch(() => "");
      const converted = convertConfig(
        text,
        machines.map((t) => ({
          label: t.label,
          ssh: sshTarget(t) ?? "",
          session: t.session ?? "",
        })),
        (word) => Bun.which(word) !== null,
      );
      process.stdout.write(converted.text);
      for (const note of converted.notes) console.error(`note: ${note}`);
      return 0;
    }
    if (positionals.length > 0)
      throw new Error(`unexpected "${positionals[0]}"`);
    const session = sessionName(values.session, env);
    const stateDir = values["state-dir"] ?? null;
    // The dashboard followed these machines, and config.yaml's machines
    // name them by Herdr's label.
    const machines = stateDir ? await savedMachineTargets() : [];
    const changes = await importAgents(
      localTarget(session),
      machines.map((target) => ({ target, id: target.label })),
      {
        session,
        env,
        stateDir,
        dryRun: values["dry-run"] ?? false,
        now: Date.now(),
        // The import runs on the agents' machine.
        readModel: (agent) => readModel(agent, null),
        print: (line) => console.log(line),
      },
    );
    console.log(
      values["dry-run"]
        ? `dry run: ${changes} changes, wrote nothing`
        : `${changes} changes`,
    );
    return 0;
  } catch (err) {
    console.error(`ama import-herdr: ${errorMessage(err)}`);
    return 1;
  }
}

function parse(args: string[]) {
  return parseArgs({
    args,
    options: {
      session: { type: "string" },
      "state-dir": { type: "string" },
      "dry-run": { type: "boolean" },
      config: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
