// A runner's systemd user unit, and whether a runner lives. Each runner runs
// as the transient unit ama-agent-<session>_<id>, which exists once in the
// user's systemd. An agent's ID is unique only in its session, so the name
// holds both, joined by "_", which neither can hold. RUNTIME.org, "The runner", says who lives, and docs/runtime/E5.org
// holds the facts about units.

import { existsSync, readFileSync, rmdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { agentDir, type Env, sessionPaths, socketFile } from "./paths.ts";
import { type AgentRecord, RECORD, readRecord } from "./record.ts";

/**
 * The agent's record as every reader shows it: an open record whose runner
 * died shows as closed (see asDead). Null while the folder has no record.
 */
export async function shownRecord(
  session: string,
  id: string,
  env: Env,
): Promise<AgentRecord | null> {
  const dir = agentDir(sessionPaths(session, env), id);
  const record = await readRecord(dir);
  if (!record || record.closed || (await runnerLives(session, id, env))) {
    return record;
  }
  return asDead(record, (await stat(join(dir, RECORD))).mtimeMs, env);
}

/**
 * An open record whose runner died, as closed, with the record's last write
 * as the time: by the shutdown when the runner ran before the machine's last
 * boot, and else by an error. Readers only show this. None writes it into
 * the record, so none can overwrite a runner that was just resumed.
 */
export function asDead(
  record: AgentRecord,
  lastWrite: number,
  env: Env,
): AgentRecord {
  const rebooted = record.run !== null && record.run.bootId !== bootId(env);
  return {
    ...record,
    activity: "closed",
    requests: [],
    closed: {
      at: Math.round(lastWrite),
      by: rebooted ? "shutdown" : "error",
      reason: rebooted ? "the machine restarted" : "the runner died",
      turn: record.activity === "working",
      // Only the runner knew it.
      call: null,
    },
  };
}

/**
 * The machine's boot ID, which changes with each boot. AMA_BOOT_ID takes its
 * place, so that a test can fake a reboot.
 */
export function bootId(env: Env): string {
  if (env.AMA_BOOT_ID) return env.AMA_BOOT_ID;
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

/** The states in which the unit's main process, the runner, runs or starts. */
const LIVE_STATES = ["active", "activating", "reloading"];

/** How long a killed unit may take to go away. E5 measured 5 ms. */
const GONE_WAIT_MS = 10_000;

export const unitName = (session: string, id: string) =>
  `ama-agent-${session}_${id}.service`;

/**
 * Whether the agent's runner lives: its socket accepts a connection, or its
 * unit runs. A busy runner with a full backlog refuses connections like a
 * dead one, so only the unit tells the two apart (E5).
 */
export async function runnerLives(
  session: string,
  id: string,
  env: Env,
): Promise<boolean> {
  const socket = socketFile(sessionPaths(session, env), id);
  return (await accepts(socket)) || (await unitRuns(session, id, env));
}

/** Whether the unit's main process, the runner, runs or starts. */
export async function unitRuns(
  session: string,
  id: string,
  env: Env,
): Promise<boolean> {
  return LIVE_STATES.includes(await unitState(session, id, env));
}

/**
 * What `systemctl --user is-active` says of the unit: active, activating,
 * deactivating, inactive, or failed. "inactive" also for a unit that is gone,
 * and on a machine without systemctl, which runs no units.
 */
export async function unitState(
  session: string,
  id: string,
  env: Env,
): Promise<string> {
  return (
    (await systemctl(["is-active", unitName(session, id)], env)).trim() ||
    "inactive"
  );
}

/**
 * Starts the runner `ama run <id>` as the agent's unit, with the agent's
 * folder and the variables that move the state and socket folders and fake
 * the boot ID, since a unit inherits nothing from its caller. A unit of that
 * name that already runs counts as started, so a start that is tried again
 * starts no second runner.
 */
export async function startUnit(
  session: string,
  id: string,
  cwd: string,
  env: Env,
): Promise<void> {
  const systemdRun = Bun.which("systemd-run", { PATH: env.PATH ?? "" });
  if (!systemdRun) throw new Error("systemd-run is not in the PATH");
  // A runner of another start or resume keeps the name, and systemd-run
  // fails for it below.
  if (!(await unitRuns(session, id, env))) await cgroupFree(session, id, env);
  const vars = [
    "AMA_STATE_DIR",
    "AMA_RUNTIME_DIR",
    "AMA_BOOT_ID",
    "AMA_BUILD",
    "AMA_BUN",
  ].flatMap((key) => (env[key] ? [`--setenv=${key}=${env[key]}`] : []));
  const child = Bun.spawn(
    [
      systemdRun,
      "--user",
      "--collect",
      "--quiet",
      `--unit=${unitName(session, id)}`,
      `--working-directory=${cwd}`,
      ...vars,
      // The holder, from the package's build that the launcher names, so
      // that it changes only with the package (LIVE.org, "The runner:
      // holder and logic").
      ...(env.AMA_BUILD ? [env.AMA_BUILD] : SELF),
      "run",
      id,
      "--session",
      session,
    ],
    { env: env as Record<string, string>, stdout: "ignore", stderr: "pipe" },
  );
  const [stderr, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code === 0 || (await unitRuns(session, id, env))) return;
  throw new Error(`systemd-run failed: ${stderr.trim()}`);
}

/**
 * Ends the agent's unit at once, with every process in it, and waits until
 * systemd let it go. A start waits for its cgroup (cgroupFree). A plain stop waits up to 90 s for leftovers that ignore
 * SIGTERM (E5). Does nothing when no unit is there.
 */
export async function killUnit(
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  if ((await unitState(session, id, env)) === "inactive") return;
  await systemctl(["kill", "--signal=KILL", unitName(session, id)], env);
  const deadline = Date.now() + GONE_WAIT_MS;
  while ((await unitState(session, id, env)) !== "inactive") {
    if (Date.now() > deadline) {
      throw new Error(`the unit ${unitName(session, id)} does not go away`);
    }
    await Bun.sleep(20);
  }
}

/**
 * Waits until the cgroup of an earlier run of the unit is gone, so that a
 * new run gets a cgroup of its own. When a task in the cgroup is still
 * dying as systemd removes it, as a logic that got SIGKILL together with the
 * holder can be, systemd leaves the cgroup behind, also after it forgot the
 * unit. A new run with the same name then joined that cgroup, and the
 * journal showed it die by SIGKILL at once, with the old run's CPU time. An
 * empty one goes here. The cgroup lies in the slice of `systemd-run
 * --user`, so its path holds also when systemd has forgotten the unit.
 */
async function cgroupFree(
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  const slice = (
    await systemctl(["show", "-p", "ControlGroup", "--value", "app.slice"], env)
  ).trim();
  if (!slice) return;
  const group = `/sys/fs/cgroup${slice}/${unitName(session, id)}`;
  const deadline = Date.now() + GONE_WAIT_MS;
  // A run of another start or resume may take the name meanwhile.
  while (existsSync(group) && !(await unitRuns(session, id, env))) {
    if (Date.now() > deadline) {
      throw new Error(
        `the cgroup of an earlier run of ${unitName(session, id)} does not go away`,
      );
    }
    try {
      if (!populated(group)) {
        rmdirSync(group);
        continue;
      }
    } catch {
      // Gone meanwhile, or taken by a new run.
    }
    await Bun.sleep(20);
  }
}

/**
 * Whether a cgroup still holds a task, also a dying one, which cgroup.procs
 * can leave out. The kernel and systemd tell an empty cgroup by this flag.
 */
function populated(group: string): boolean {
  try {
    return readFileSync(`${group}/cgroup.events`, "utf8").includes(
      "populated 1",
    );
  } catch {
    // The cgroup is gone.
    return false;
  }
}

/** Sends SIGTERM to the runner alone, which then closes the agent. */
export async function terminateRunner(
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  await systemctl(
    ["kill", "--kill-whom=main", "--signal=TERM", unitName(session, id)],
    env,
  );
}

/** The last lines that the unit wrote to the journal, such as a runner's failure before its log. */
export async function journal(
  session: string,
  id: string,
  env: Env,
): Promise<string> {
  const journalctl = Bun.which("journalctl", { PATH: env.PATH ?? "" });
  if (!journalctl) return "";
  const args = ["--user", "-u", unitName(session, id), "-n", "20", "-o", "cat"];
  const child = Bun.spawn([journalctl, ...args], {
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "ignore",
  });
  return (await new Response(child.stdout).text()).trim();
}

/**
 * How a unit, or the dashboard, runs this code: the compiled executable by
 * its full store path, which a unit keeps while it runs, or Bun with main.ts
 * in a checkout.
 */
export const SELF = import.meta.path.startsWith("/$bunfs/")
  ? [process.execPath]
  : [process.execPath, new URL("../main.ts", import.meta.url).pathname];

/** Runs `systemctl --user` and returns its output, whatever its exit code. */
async function systemctl(args: string[], env: Env): Promise<string> {
  const command = Bun.which("systemctl", { PATH: env.PATH ?? "" });
  if (!command) return "";
  const child = Bun.spawn([command, "--user", ...args], {
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return stdout;
}

/** Whether the socket takes a connection, which a live runner's does (E5). */
export function accepts(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = createConnection(socket);
    conn.once("connect", () => {
      conn.destroy();
      resolve(true);
    });
    conn.once("error", () => resolve(false));
  });
}
