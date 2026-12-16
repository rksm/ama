// A runner's unit, the dashboard's service, and whether a runner lives. A unit
// is what keeps a runner alive on its machine apart from whoever started it: a
// transient systemd user unit on Linux, and a launchd job in the user's
// Background domain on macOS. Each runner runs as the unit
// ama-agent-<session>_<id>, which exists once for the user. An agent's ID is
// unique only in its session, so the name holds both, joined by "_", which
// neither can hold. The dashboard service is a systemd user service on Linux
// and a launchd agent in the GUI domain on macOS (nix/module.nix). This file is
// the only one that knows systemd or launchd. BRIEF.org, "The runner", "systemd
// and the machines", "launchd and the Macs", and "The server across an apply"
// hold the spec and facts.

import { spawn as spawnDetached } from "node:child_process";
import { existsSync, readFileSync, rmdirSync } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  agentDir,
  agentFolder,
  type Env,
  sessionPaths,
  socketFile,
} from "./paths.ts";
import { type AgentRecord, RECORD, readRecord } from "./record.ts";

/** macOS runs each runner as a launchd job, and Linux as a systemd user unit. */
export const LAUNCHD = process.platform === "darwin";

/**
 * Whether this machine runs a supported service manager for the dashboard
 * service and the live changes: systemd on Linux, or launchd on macOS.
 */
export const LIVE_SUPPORTED =
  process.platform === "linux" || process.platform === "darwin";

/**
 * The default dashboard service name of nix/module.nix: the systemd user unit
 * on Linux, and home-manager's launchd agent label on macOS.
 */
export const DEFAULT_SERVICE_UNIT = LAUNCHD
  ? "org.nix-community.home.all-my-agents"
  : "all-my-agents.service";

/**
 * The routines' tick of nix/module.nix (ROUTINES.org, "The tick"): the
 * oneshot unit that its timer starts each minute on Linux, and the launchd
 * agent's label on macOS. ama reads its log as the dashboard service's.
 * $AMA_TICK_UNIT names another, as $AMA_UNIT does the service: tests set
 * one that does not exist (test/fake-session.ts).
 */
const tickUnit = (env: Env) =>
  env.AMA_TICK_UNIT ??
  (LAUNCHD
    ? "org.nix-community.home.ama-routine-tick"
    : "ama-routine-tick.service");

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
  // A runner writes its close before it stops listening, so it may have
  // closed between the read and the check: only a read after the check
  // shows its last write, as watch.ts's look after its check does.
  const last = await readRecord(dir);
  if (!last || last.closed) return last;
  return asDead(last, (await stat(join(dir, RECORD))).mtimeMs, env);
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

/** The machine's boot ID, which no process outlives. */
let machineBoot: string | null = null;

/**
 * The machine's boot ID, which changes with each boot: Linux's boot_id, and
 * macOS's kern.bootsessionuuid. AMA_BOOT_ID takes its place, so that a test
 * can fake a reboot. Empty when the machine names none.
 */
export function bootId(env: Env): string {
  if (env.AMA_BOOT_ID) return env.AMA_BOOT_ID;
  machineBoot ??= LAUNCHD
    ? Bun.spawnSync(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"])
        .stdout.toString()
        .trim()
    : (() => {
        try {
          return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
        } catch {
          return "";
        }
      })();
  return machineBoot;
}

/**
 * Why a runner got SIGTERM: a shutdown, or another signal. On Linux, the
 * user's systemd says "stopping" during a shutdown (E5), and no answer
 * counts as a shutdown too. On macOS, launchd sends it at a shutdown, and
 * also for a restart of the agent or a stop by hand, which launchd does not
 * tell apart. So every SIGTERM counts as a shutdown there, since a reboot's
 * agents must resume, and a restart resumes its agent anyway. The reason
 * names kern.willshutdown, which may tell a shutdown (E11).
 */
export async function terminatedBy(
  env: Env,
): Promise<{ by: "shutdown" | "signal"; reason: string }> {
  if (LAUNCHD) {
    const flag = Bun.spawnSync(["/usr/sbin/sysctl", "-n", "kern.willshutdown"])
      .stdout.toString()
      .trim();
    return {
      by: "shutdown",
      reason: `SIGTERM from launchd, while kern.willshutdown was ${flag || "unknown"}`,
    };
  }
  const state = await systemState(env);
  return {
    by: state === "stopping" || state === null ? "shutdown" : "signal",
    reason: `SIGTERM while the user's systemd was ${state ?? "not answering"}`,
  };
}

/**
 * Whether the host is shutting down right now, checked when a harness exits
 * before the runner's own SIGTERM handler runs (for example `agy` catching
 * systemd's control-group SIGTERM and exiting with code 0). Unlike
 * `terminatedBy`, a missing or quiet `systemctl` does not count as a shutdown
 * here so a harness crash without systemd still records `by: "exit"`.
 */
export async function shuttingDown(env: Env): Promise<string | null> {
  if (LAUNCHD) {
    const flag = Bun.spawnSync(["/usr/sbin/sysctl", "-n", "kern.willshutdown"])
      .stdout.toString()
      .trim();
    return flag === "1" ? "macOS was shutting down" : null;
  }
  const state = await systemState(env);
  return state === "stopping" ? "the user's systemd was stopping" : null;
}

/** The states in which the unit's main process, the runner, runs or starts. */
const LIVE_STATES = ["active", "activating", "reloading"];

/** How long a killed unit may take to go away. E5 measured 5 ms, and E11 18 ms. */
const GONE_WAIT_MS = 10_000;

/**
 * How long launchd waits after its SIGTERM before it kills the job. The
 * runner waits up to 10 s for its harness to stop, and then closes the agent.
 */
const EXIT_TIMEOUT_S = 20;

export const unitName = (session: string, id: string) =>
  `ama-agent-${session}_${id}${LAUNCHD ? "" : ".service"}`;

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
 * The unit's state, as `systemctl --user is-active` says it: active,
 * activating, deactivating, inactive, or failed. "inactive" also for a unit
 * that is gone, and on a machine without systemctl, which runs no units. A
 * launchd job is "active" while it runs, "activating" while launchd is about
 * to start it for the first time ("spawn scheduled", or "xpcproxy" for a
 * moment after the bootstrap), and "failed" when it stays loaded without
 * a process, as after a holder that crashed, or a program that launchd could
 * not start and tries again (E11).
 */
export function unitState(
  session: string,
  id: string,
  env: Env,
): Promise<string> {
  return stateOf(unitName(session, id), env);
}

/** The state of the unit or job of this name, as unitState says it. */
async function stateOf(unit: string, env: Env): Promise<string> {
  if (LAUNCHD) {
    const { stdout } = await launchctl(["print", job(unit)], env);
    // Its own lines come first, at one tab, before those of its parts.
    const state = /^\tstate = (.*)$/m.exec(stdout)?.[1];
    if (state === undefined) return "inactive";
    if (state === "running") return "active";
    const ran = !/^\tlast exit code = \(never exited\)$/m.test(stdout);
    const starts = state === "spawn scheduled" || state === "xpcproxy";
    return starts && !ran ? "activating" : "failed";
  }
  return (await systemctl(["is-active", unit], env)).trim() || "inactive";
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
  const vars = unitVars(env);
  const command = [
    // The holder, from the package's build that the launcher names, so that
    // it changes only with the package (BRIEF.org, "The runner: holder and
    // logic").
    ...(env.AMA_BUILD ? [env.AMA_BUILD] : SELF),
    "run",
    id,
    "--session",
    session,
  ];
  if (LAUNCHD) return startJob(session, id, cwd, vars, command, env);
  const systemdRun = Bun.which("systemd-run", { PATH: env.PATH ?? "" });
  if (!systemdRun) throw new Error("systemd-run is not in the PATH");
  // A runner of another start or resume keeps the name, and systemd-run
  // fails for it below.
  await cgroupFree(unitName(session, id), env);
  const child = Bun.spawn(
    [
      systemdRun,
      "--user",
      "--collect",
      "--quiet",
      `--unit=${unitName(session, id)}`,
      // Where cgroupFree looks for the cgroup of an earlier run.
      "--slice=app.slice",
      `--working-directory=${cwd}`,
      ...Object.entries(vars).map(([key, value]) => `--setenv=${key}=${value}`),
      ...command,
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

/** The caller's variables that a unit needs and inherits not. */
function unitVars(env: Env): Record<string, string> {
  return Object.fromEntries(
    [
      "AMA_STATE_DIR",
      "AMA_RUNTIME_DIR",
      // The runner reads config.yaml too, such as its message-hold.
      "AMA_CONFIG",
      "AMA_BOOT_ID",
      "AMA_BUILD",
      "AMA_BUN",
      "AMA_OMNI",
      "AMA_ROUTINES_DIR",
    ]
      .filter((key) => env[key])
      .map((key) => [key, env[key] as string]),
  );
}

/**
 * Starts the runner as a launchd job of the user's Background domain, which
 * outlives the session that started it, the dashboard's own job in the GUI
 * domain, and, as launchctl(1) says, a logout (E11). The job's definition
 * goes into the agent's folder, and its output into its log there. launchd
 * gives a job none of the shell's variables, so it gets the PATH that
 * nix-darwin gives a shell, to find the harnesses, git, and direnv. A job
 * that a crash left loaded keeps the name, so it goes first.
 */
async function startJob(
  session: string,
  id: string,
  cwd: string,
  vars: Record<string, string>,
  command: string[],
  env: Env,
): Promise<void> {
  if (!Bun.which("launchctl", { PATH: env.PATH ?? "" })) {
    throw new Error("launchctl is not in the PATH");
  }
  const dir = agentDir(sessionPaths(session, env), id);
  const home = env.HOME ?? "";
  const user = env.USER ?? "";
  const definition = join(dir, "launchd.plist");
  await writePlist(definition, {
    Label: unitName(session, id),
    ProgramArguments: command,
    WorkingDirectory: cwd,
    EnvironmentVariables: {
      ...vars,
      // As nix/module.nix gives the dashboard's launchd agent.
      PATH: [
        `${home}/.nix-profile/bin`,
        `/etc/profiles/per-user/${user}/bin`,
        "/run/current-system/sw/bin",
        "/nix/var/nix/profiles/default/bin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ].join(":"),
    },
    // Without it, launchd refuses the job in the Background domain.
    LimitLoadToSessionType: "Background",
    RunAtLoad: true,
    ExitTimeOut: EXIT_TIMEOUT_S,
    StandardOutPath: join(dir, JOB_LOG),
    StandardErrorPath: join(dir, JOB_LOG),
  });
  const bootstrap = () =>
    launchctl(["bootstrap", `user/${process.getuid?.()}`, definition], env);
  let loaded = await bootstrap();
  // lessismore: a resume that runs at the same moment may have started its
  // job meanwhile, which this bootout then ends. A holder removes its own
  // job when it ends, so only a crash leaves one. Revisit when two resumes
  // meet a crashed runner.
  if (loaded.code !== 0 && (await unitState(session, id, env)) === "failed") {
    await launchctl(["bootout", job(unitName(session, id))], env);
    loaded = await bootstrap();
  }
  if (loaded.code === 0 || (await unitRuns(session, id, env))) return;
  throw new Error(`launchctl bootstrap failed: ${loaded.stderr.trim()}`);
}

/**
 * Removes the runner's own launchd job when its holder ends, as systemd's
 * --collect does with a unit, so that the name is free for the next run.
 * The bootout sends the holder a SIGTERM, which it no longer heeds, and
 * returns before the holder exits (E11). launchd names the job in
 * XPC_SERVICE_NAME, so a holder that runs by hand removes no job. Does
 * nothing on Linux.
 */
export async function endOwnUnit(
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  if (LAUNCHD && env.XPC_SERVICE_NAME === unitName(session, id)) {
    await launchctl(["bootout", job(unitName(session, id))], env);
  }
}

/**
 * Ends the agent's unit at once, with every process in it, and waits until
 * systemd or launchd has let it go. A start waits for its cgroup
 * (cgroupFree). A plain stop waits up to 90 s for leftovers that ignore
 * SIGTERM (E5). On macOS, a process that left the job's process group
 * outlives the kill. Does nothing when no unit is there.
 */
export function killUnit(session: string, id: string, env: Env): Promise<void> {
  return killNamed(unitName(session, id), env);
}

/** Ends the unit or job of this name, as killUnit says. */
async function killNamed(unit: string, env: Env): Promise<void> {
  if ((await stateOf(unit, env)) === "inactive") return;
  if (LAUNCHD) {
    // The holder leads the job's process group, and launchd would send the
    // rest of it only SIGTERM, which a logic that hangs never takes (E11).
    // So the whole group goes, and the bootout frees the name.
    const { stdout } = await launchctl(["print", job(unit)], env);
    const pid = /^\tpid = (\d+)$/m.exec(stdout)?.[1];
    if (pid) {
      try {
        process.kill(-Number(pid), "SIGKILL");
      } catch {
        // It ended meanwhile.
      }
    }
    await launchctl(["bootout", job(unit)], env);
  } else {
    await systemctl(["kill", "--signal=KILL", unit], env);
  }
  const deadline = Date.now() + GONE_WAIT_MS;
  let state = await stateOf(unit, env);
  while (state !== "inactive") {
    // A unit without --collect, as a listener's, stays failed after the kill.
    if (state === "failed" && !LAUNCHD) {
      await systemctl(["reset-failed", unit], env);
    }
    if (Date.now() > deadline) {
      throw new Error(`the unit ${unit} does not go away`);
    }
    await Bun.sleep(20);
    state = await stateOf(unit, env);
  }
}

/**
 * Waits until the cgroup of an earlier run of the unit is gone, so that a
 * new run gets a cgroup of its own. When a task in the cgroup is still
 * dying as systemd removes it, as a logic that got SIGKILL together with the
 * holder can be, systemd leaves the cgroup behind, also after it forgot the
 * unit. A new run with the same name joins that cgroup. In the journal,
 * such a run died by SIGKILL at once, with the old run's CPU time. This
 * removes an empty one. The unit starts in app.slice (startUnit's --slice),
 * so the path of its cgroup holds also after systemd has forgotten the unit.
 */
async function cgroupFree(unit: string, env: Env): Promise<void> {
  const slice = (
    await systemctl(["show", "-p", "ControlGroup", "--value", "app.slice"], env)
  ).trim();
  if (!slice) return;
  const group = `/sys/fs/cgroup${slice}/${unit}`;
  const deadline = Date.now() + GONE_WAIT_MS;
  // A run of another start or resume may take the name meanwhile.
  while (existsSync(group) && !LIVE_STATES.includes(await stateOf(unit, env))) {
    if (Date.now() > deadline) {
      throw new Error(
        `the cgroup of an earlier run of ${unit} does not go away`,
      );
    }
    // The kernel refuses to remove a cgroup that holds a task.
    try {
      rmdirSync(group);
      continue;
    } catch {
      // A task in it still dies, or it is gone.
    }
    await Bun.sleep(20);
  }
}

/** The unit of a routine's listener: ama-listen-<session>_<routine>. */
export const listenerName = (session: string, routine: string) =>
  `ama-listen-${session}_${routine}${LAUNCHD ? "" : ".service"}`;

/** Whether the routine's listener ran on, started now, or ended, with its last lines. */
export type Listener = "runs" | "started" | { ended: string };

/**
 * Makes sure that the routine's listener runs (ROUTINES.org, "Pushed
 * events", P22). The unit runs the folder's `listen`, and each line that it
 * prints goes to `ama routine event <routine>`, which puts it into the inbox.
 * The unit ends with a failure whenever `listen` or the event command ends,
 * and stays so: systemd
 * keeps a failed unit that started without --collect, and launchd keeps a
 * job that exited. So the tick learns of an end, also of one with exit code
 * 0. A reboot removes the unit, which is no end of the listener. An end
 * frees the name and starts nothing, so that the tick starts the listener
 * again after the waits of a failed check (P11). A listener that runs from
 * another folder than `folder` starts again from it, which is no end either:
 * listen.folder in the record names the folder of the last start. `record`
 * is ama's record folder of the routine: the listener gets it as
 * AMA_ROUTINE_DIR, and its log and a launchd job's definition go there.
 */
export async function ensureListener(
  session: string,
  routine: string,
  folder: string,
  record: string,
  env: Env,
): Promise<Listener> {
  const unit = listenerName(session, routine);
  const state = await stateOf(unit, env);
  const ranFrom = join(record, LISTEN_FOLDER);
  const stamp = env.AMA_ROUTINE_SILENT === "1" ? `${folder}\nsilent` : folder;
  // A unit that ends is failed at the next look.
  if (LIVE_STATES.includes(state) || state === "deactivating") {
    // The folder is a copy of the routine's scripts (P27), which moves when
    // one of them changes, and silent mode changes AMA_ROUTINE_SILENT: a
    // listener running an older copy or mode starts again cleanly.
    if ((await readFile(ranFrom, "utf8").catch(() => "")) === stamp) {
      return "runs";
    }
    await endListener(unit, record, env);
  } else if (state === "failed") {
    const log = Bun.file(join(record, LISTEN_LOG));
    // A negative start gives "" for a small file on macOS (seen on airy).
    const tail = await log
      .slice(Math.max(0, log.size - 4096))
      .text()
      .catch(() => "");
    // lessismore: a crash of the tick between this free and its note of the
    // failed check skips the check's wait once. Revisit when the tick's
    // look and start of a listener become two calls.
    await killNamed(unit, env);
    return { ended: tail.trimEnd().split("\n").slice(-5).join("\n") };
  }
  await writeFile(ranFrom, stamp);
  // The tick's PATH, which the launcher gives the tools of ama's package,
  // such as the flock of the event command. A unit's own PATH lacks them on
  // macOS (seen on airy). A tick that a shell started, such as `ama routine
  // run`, passes on that shell's PATH until the listener's next start.
  // `folder` is the copy of the scripts (P27), and AMA_ROUTINE_FOLDER names
  // the routine's working folder, as for a trigger script.
  const vars: Record<string, string> = {
    ...unitVars(env),
    AMA_SESSION: session,
    AMA_ROUTINE_DIR: record,
    PATH: env.PATH ?? "",
  };
  if (env.AMA_ROUTINE_FOLDER) vars.AMA_ROUTINE_FOLDER = env.AMA_ROUTINE_FOLDER;
  if (env.AMA_ROUTINE_SILENT === "1") vars.AMA_ROUTINE_SILENT = "1";
  // The errors of each start go to a log of their own, in place of the
  // journal, which loses the unit of a line whose process ended at once.
  // `listen` runs in a process group of its own (set -m), whose leader's PID
  // goes into listen.pid, so that endListener can end it alone. When either
  // side of the pipe ends, a SIGKILL of both groups ends the other side and
  // fails the unit, since a listener whose event command died would lose
  // each line. The event command runs this code, so a listener moves to a
  // live commit only at its next start.
  // lessismore: the log grows while the listener runs. Revisit when a
  // listener writes much to stderr.
  const command = [
    "/bin/sh",
    "-c",
    `r=$AMA_ROUTINE_DIR; exec 2>"$r/${LISTEN_LOG}"; rm -f "$r/${LISTEN_PID}"; { set -m; ./listen & echo $! > "$r/${LISTEN_PID}"; wait $!; echo "the listener ended with exit code $?" >&2; } | { "$@"; echo "ama routine event ended with exit code $?" >&2; kill -KILL -"$(cat "$r/${LISTEN_PID}")" 0 2>/dev/null; }; exit 1`,
    "ama-listen",
    ...SELF,
    "routine",
    "event",
    routine,
    "--session",
    session,
  ];
  if (LAUNCHD) {
    const definition = join(record, "listen.plist");
    await writePlist(definition, {
      Label: unit,
      ProgramArguments: command,
      WorkingDirectory: folder,
      EnvironmentVariables: vars,
      LimitLoadToSessionType: "Background",
      RunAtLoad: true,
    });
    const loaded = await launchctl(
      ["bootstrap", `user/${process.getuid?.()}`, definition],
      env,
    );
    if (loaded.code !== 0) {
      throw new Error(`launchctl bootstrap failed: ${loaded.stderr.trim()}`);
    }
    return "started";
  }
  const systemdRun = Bun.which("systemd-run", { PATH: env.PATH ?? "" });
  if (!systemdRun) throw new Error("systemd-run is not in the PATH");
  // A restart after a SIGKILL may meet the cgroup of the killed run.
  await cgroupFree(unit, env);
  const child = Bun.spawn(
    [
      systemdRun,
      "--user",
      "--quiet",
      `--unit=${unit}`,
      "--slice=app.slice",
      `--working-directory=${folder}`,
      ...Object.entries(vars).map(([key, value]) => `--setenv=${key}=${value}`),
      ...command,
    ],
    { env: env as Record<string, string>, stdout: "ignore", stderr: "pipe" },
  );
  const [stderr, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`systemd-run failed: ${stderr.trim()}`);
  return "started";
}

/**
 * Ends the routine's listener, such as for a routine that Robert turned off.
 * The tick calls it at each look at a routine without `listen`, so it costs
 * only a file's look when no listener started since the last end: a start
 * writes listen.folder first, and an end removes it last.
 */
export async function stopListener(
  session: string,
  routine: string,
  record: string,
  env: Env,
): Promise<void> {
  if (!existsSync(join(record, LISTEN_FOLDER))) return;
  await endListener(listenerName(session, routine), record, env);
}

/** How long endListener waits for the event command to write what it holds. */
const DRAIN_MS = 5_000;

/**
 * Ends a listener without losing a line that it printed, such as one that
 * the webhook answered 202 for: a SIGTERM ends the group of `listen` first,
 * the event command then reads to the end of its input and writes what it
 * holds, and its end ends the unit. A unit that is still there after
 * DRAIN_MS goes by SIGKILL. The event command writes under the inbox's own
 * lock, so the drain works also while the caller holds the routine's lock,
 * as the tick does.
 */
async function endListener(
  unit: string,
  record: string,
  env: Env,
): Promise<void> {
  const pid = Number(
    await readFile(join(record, LISTEN_PID), "utf8").catch(() => ""),
  );
  const runs = async () =>
    [...LIVE_STATES, "deactivating"].includes(await stateOf(unit, env));
  if (pid > 0 && (await runs())) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // The group ended meanwhile.
    }
    const deadline = Date.now() + DRAIN_MS;
    while (Date.now() < deadline && (await runs())) await Bun.sleep(20);
  }
  await killNamed(unit, env);
  await rm(join(record, LISTEN_FOLDER), { force: true });
}

/** The file in a routine's record folder that takes the errors of its listener's last start. */
const LISTEN_LOG = "listen.log";

/** The file in a routine's record folder that names the PID of its listen's process group. */
const LISTEN_PID = "listen.pid";

/** The file in a routine's record folder that names the folder of its listener's last start. */
const LISTEN_FOLDER = "listen.folder";

/** Sends SIGTERM to the runner alone, which then closes the agent. */
export async function terminateRunner(
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  if (LAUNCHD) {
    await launchctl(["kill", "SIGTERM", job(unitName(session, id))], env);
    return;
  }
  await systemctl(
    ["kill", "--kill-whom=main", "--signal=TERM", unitName(session, id)],
    env,
  );
}

/** The file in the agent's folder that takes a launchd job's output. */
export const JOB_LOG = "launchd.log";

/** Safe characters for a systemd unit name or launchd job label (also SSH-safe). */
const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9@._:-]{0,255}$/;

/** Validates a systemd unit name or launchd label before passing it to tools or SSH. */
export function checkUnitName(unit: string): string {
  if (!UNIT_NAME.test(unit)) {
    throw new Error(`bad unit name ${JSON.stringify(unit)}`);
  }
  return unit;
}

/** The path of a runner's launchd job log file on macOS. */
export function runnerJobLog(session: string, id: string, env: Env): string {
  return join(agentFolder(session, id, env), JOB_LOG);
}

/**
 * A launchd agent's log file on macOS: nix/module.nix names it after the
 * agent, as ~/Library/Logs/all-my-agents.log for the dashboard service.
 */
export function serviceLogFile(env: Env, unit: string): string {
  const name = unit.replace(/^org\.nix-community\.home\./, "");
  return join(env.HOME || homedir(), "Library", "Logs", `${name}.log`);
}

/**
 * The last lines that the unit wrote to the journal, or the job to its log,
 * such as a runner's failure before its own log.
 */
export async function journal(
  session: string,
  id: string,
  env: Env,
): Promise<string> {
  if (LAUNCHD) {
    const file = join(agentDir(sessionPaths(session, env), id), JOB_LOG);
    const text = await readFile(file, "utf8").catch(() => "");
    return text.trimEnd().split("\n").slice(-20).join("\n");
  }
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

/**
 * What `systemctl --user is-system-running` says, or null when it gives no
 * answer. During a shutdown the user's systemd is "stopping" (E5).
 */
async function systemState(env: Env): Promise<string | null> {
  const command = Bun.which("systemctl", { PATH: env.PATH ?? "" });
  if (!command) return null;
  try {
    const child = Bun.spawn([command, "--user", "is-system-running"], {
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    // Its exit code is not 0 for most states, so only the text counts.
    const state = (await new Response(child.stdout).text()).trim();
    return state || null;
  } catch {
    return null;
  }
}

/** A job of the user's Background domain in launchd: user/<uid>/<label>. */
const job = (label: string) => `user/${process.getuid?.()}/${label}`;

/** The dashboard's agent in launchd: gui/<uid>/<label>. */
const serviceJob = (label: string) => `gui/${process.getuid?.()}/${label}`;

/**
 * Restarts the dashboard service: a systemd user unit on Linux, or a launchd
 * agent in the GUI domain on macOS. Returns what failed, or null.
 */
export async function restartService(
  unit: string,
  env: Env,
): Promise<string | null> {
  checkUnitName(unit);
  if (LAUNCHD) {
    const target = serviceJob(unit);
    const result = await launchctl(["kickstart", "-k", target], env);
    return result.code === 0
      ? null
      : `launchctl could not restart ${target}: ${result.stderr.trim()}`;
  }
  const command = Bun.which("systemctl", { PATH: env.PATH ?? "" });
  if (!command) return "systemctl is not in the PATH";
  const child = Bun.spawn([command, "--user", "restart", unit], {
    env: env as Record<string, string>,
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return code === 0
    ? null
    : `systemctl could not restart ${unit}: ${stderr.trim()}`;
}

/**
 * Whether the dashboard service runs on this machine. agent-1 and agent-2
 * have none, and a stopped one stays stopped. Throws when systemd cannot
 * tell.
 */
export async function serviceRuns(unit: string, env: Env): Promise<boolean> {
  if (LAUNCHD) {
    const job = await launchctl(["print", serviceJob(unit)], env);
    return job.code === 0 && /^\s*state = running$/m.test(job.stdout);
  }
  const command = Bun.which("systemctl", { PATH: env.PATH ?? "" });
  if (!command) throw new Error("systemctl is not in the PATH");
  const child = Bun.spawn(
    [command, "--user", "show", "--property=ActiveState", "--value", unit],
    { env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" },
  );
  const [state, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(
      `systemctl could not tell whether ${unit} runs: ${stderr.trim()}`,
    );
  }
  return ["active", "activating", "reloading"].includes(state.trim());
}

/** The dashboard service's live status, as systemd or launchd reports it. */
export interface ServiceStatus {
  unit: string;
  running: boolean;
  pid: number | null;
  startedAt: number | null;
}

/**
 * Schedules a dashboard service restart after a brief pause in a detached
 * process so a caller inside the service (or over SSH) can return first.
 * Returns what failed to schedule, or null.
 */
export async function restartServiceDetached(
  unit: string,
  env: Env,
): Promise<string | null> {
  checkUnitName(unit);
  const manager = LAUNCHD ? "launchctl" : "systemctl";
  const bin = Bun.which(manager, { PATH: env.PATH ?? "" });
  if (!bin) return `${manager} is not in the PATH`;
  const restartCmd = LAUNCHD
    ? [bin, "kickstart", "-k", serviceJob(unit)]
    : [bin, "--user", "restart", unit];
  const sh = Bun.which("sh", { PATH: env.PATH ?? "" }) ?? "/bin/sh";
  const runner = [
    sh,
    "-c",
    'sleep 0.2; exec "$@"',
    "ama-restart",
    ...restartCmd,
  ];
  // On Linux, run outside the dashboard service's cgroup via systemd-run when
  // available so systemd stopping the dashboard does not kill the restart job.
  // Without --wait, systemd-run exits as soon as the transient unit starts, so
  // awaiting its exit code reports real failures without delaying the restart.
  const systemdRun = !LAUNCHD
    ? Bun.which("systemd-run", { PATH: env.PATH ?? "" })
    : null;
  if (systemdRun) {
    try {
      const child = Bun.spawn(
        [systemdRun, "--user", "--collect", "--quiet", ...runner],
        {
          env: env as Record<string, string>,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          timeout: 5000,
        },
      );
      const [stderr, code] = await Promise.all([
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return code === 0
        ? null
        : `systemd-run could not schedule restart of ${unit}: ${stderr.trim() || `exited with code ${code}`}`;
    } catch (err) {
      return `could not schedule restart of ${unit}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  // On macOS (or Linux without systemd-run), spawn in its own session/process
  // group so stopping the dashboard does not SIGTERM the delayed restart.
  // Wait for `spawn` or `error` since child_process.spawn emits launch failures
  // asynchronously rather than throwing.
  try {
    const child = spawnDetached(runner[0] as string, runner.slice(1), {
      env: env as Record<string, string>,
      stdio: "ignore",
      detached: true,
    });
    const spawnErr = await new Promise<Error | null>((resolve) => {
      child.once("spawn", () => resolve(null));
      child.once("error", resolve);
    });
    if (spawnErr) {
      return `could not schedule restart of ${unit}: ${spawnErr.message}`;
    }
    child.unref();
    return null;
  } catch (err) {
    return `could not schedule restart of ${unit}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Status of the dashboard service on this machine: running state, main PID,
 * and start timestamp. Returns null when no service manager answers or the
 * service is not installed on this machine (e.g. agent-1 / agent-2).
 */
export async function serviceStatus(
  unit: string,
  env: Env,
): Promise<ServiceStatus | null> {
  checkUnitName(unit);
  if (LAUNCHD) {
    const info = await launchctl(["print", serviceJob(unit)], env, 5000);
    if (info.code !== 0) return null;
    const running = /^\tstate = running$/m.test(info.stdout);
    const pidMatch = /^\tpid = (\d+)$/m.exec(info.stdout)?.[1];
    const pid = pidMatch && Number(pidMatch) > 0 ? Number(pidMatch) : null;
    const startedAt =
      running && pid !== null ? await processStartTime(pid, env) : null;
    return { unit, running, pid, startedAt };
  }
  const command = Bun.which("systemctl", { PATH: env.PATH ?? "" });
  if (!command) return null;
  try {
    const child = Bun.spawn(
      [
        command,
        "--user",
        "show",
        "--timestamp=unix",
        "-p",
        "LoadState",
        "-p",
        "ActiveState",
        "-p",
        "MainPID",
        "-p",
        "ExecMainStartTimestamp",
        "-p",
        "ActiveEnterTimestamp",
        unit,
      ],
      {
        env: env as Record<string, string>,
        stdout: "pipe",
        stderr: "ignore",
        timeout: 5000,
      },
    );
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    if (code !== 0) return null;
    const props = new Map<string, string>();
    for (const line of stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) props.set(line.slice(0, eq), line.slice(eq + 1).trim());
    }
    const loadState = props.get("LoadState") ?? "";
    const activeState = props.get("ActiveState") ?? "";
    if (loadState === "not-found" && activeState === "inactive") return null;
    const running = LIVE_STATES.includes(activeState);
    const rawPid = Number(props.get("MainPID") ?? "0");
    const pid =
      running && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
    const startedAt = running
      ? (parseSystemdTimestamp(props.get("ExecMainStartTimestamp")) ??
        parseSystemdTimestamp(props.get("ActiveEnterTimestamp")))
      : null;
    return { unit, running, pid, startedAt };
  } catch {
    return null;
  }
}

/** The routines' timer of this machine, as systemd or launchd reports it. */
export interface TickStatus {
  unit: string;
  /** Whether the timer starts the tick: on macOS, whether launchd loaded the agent. */
  active: boolean;
  /** When the last tick started, or null where the service manager does not say (launchd). */
  lastAt: number | null;
  /** How the last tick ended: "running", "ok", "exit N", systemd's result such as "timeout", or null before the first. */
  lastResult: string | null;
}

/**
 * The routines' timer of this machine (tickUnit), or null where none is
 * set up, as on a machine without services.all-my-agents.routines.
 */
export async function tickStatus(env: Env): Promise<TickStatus | null> {
  const unit = tickUnit(env);
  if (!UNIT_NAME.test(unit)) return null;
  if (LAUNCHD) {
    const info = await launchctl(["print", serviceJob(unit)], env, 5000);
    return info.code === 0 ? tickOfLaunchd(unit, info.stdout) : null;
  }
  const command = Bun.which("systemctl", { PATH: env.PATH ?? "" });
  if (!command) return null;
  try {
    const child = Bun.spawn(
      [
        command,
        "--user",
        "show",
        "--timestamp=unix",
        ...TICK_PROPERTIES.flatMap((p) => ["-p", p]),
        unit.replace(/\.service$/, ".timer"),
        unit,
      ],
      {
        env: env as Record<string, string>,
        stdout: "pipe",
        stderr: "ignore",
        timeout: 5000,
      },
    );
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    return code === 0 ? tickOfSystemd(unit, stdout) : null;
  } catch {
    return null;
  }
}

const TICK_PROPERTIES = [
  "LoadState",
  "ActiveState",
  "Result",
  "ExecMainStatus",
  "ExecMainStartTimestamp",
];

/**
 * The timer from `systemctl show` of the timer and the tick's unit: one
 * block of properties per unit, in that order, with a blank line between.
 * Null where the timer is not loaded.
 */
export function tickOfSystemd(unit: string, show: string): TickStatus | null {
  const [timer, service] = show
    .trim()
    .split(/\n\s*\n/)
    .map(
      (block) =>
        new Map(
          block.split("\n").map((line) => {
            const eq = line.indexOf("=");
            return [line.slice(0, eq), line.slice(eq + 1).trim()] as const;
          }),
        ),
    );
  if (!timer || !service || timer.get("LoadState") !== "loaded") return null;
  const lastAt = parseSystemdTimestamp(service.get("ExecMainStartTimestamp"));
  const result = service.get("Result");
  return {
    unit,
    active: timer.get("ActiveState") === "active",
    lastAt,
    lastResult:
      service.get("ActiveState") === "activating"
        ? "running"
        : lastAt === null
          ? null
          : result === "success"
            ? "ok"
            : result === "exit-code"
              ? `exit ${service.get("ExecMainStatus")}`
              : (result ?? null),
  };
}

/** The timer from `launchctl print` of the tick's agent, which launchd loaded. */
export function tickOfLaunchd(unit: string, print: string): TickStatus {
  const code = /^\tlast exit code = (\d+)/m.exec(print)?.[1];
  // lessismore: launchd keeps no time of a job's last start, so lastAt
  // stays null on macOS. Revisit when Robert misses it on airy.
  return {
    unit,
    active: true,
    lastAt: null,
    lastResult: /^\tstate = running$/m.test(print)
      ? "running"
      : code === undefined
        ? null
        : code === "0"
          ? "ok"
          : `exit ${code}`,
  };
}

/** Parses a systemd timestamp (`@1796468149` with --timestamp=unix, or a date string). */
function parseSystemdTimestamp(value: string | undefined): number | null {
  if (!value || value === "n/a" || value === "@0" || value === "0") return null;
  if (/^@\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value.slice(1));
    return Number.isFinite(seconds) && seconds > 0
      ? Math.round(seconds * 1000)
      : null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Reads a process's start time via `ps -o lstart= -p <pid>`, or null. */
async function processStartTime(pid: number, env: Env): Promise<number | null> {
  const ps = Bun.which("ps", { PATH: env.PATH ?? "" });
  if (!ps) return null;
  try {
    const child = Bun.spawn([ps, "-o", "lstart=", "-p", String(pid)], {
      env: { ...(env as Record<string, string>), LC_ALL: "C" },
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    if (code !== 0) return null;
    const ms = Date.parse(stdout.trim());
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

/** Where to look for the dashboard service's log after a failed apply. */
export function serviceLogHint(unit: string): string {
  return LAUNCHD
    ? "~/Library/Logs/all-my-agents.log"
    : `journalctl --user -u ${unit}`;
}

/**
 * Runs launchctl and returns its exit code and output. A test's PATH can
 * leave it out, as it can systemd-run, and then nothing runs.
 */
async function launchctl(
  args: string[],
  env: Env,
  timeout?: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const command = Bun.which("launchctl", { PATH: env.PATH ?? "" });
  if (!command) {
    return { code: 127, stdout: "", stderr: "launchctl is not in the PATH" };
  }
  try {
    const child = Bun.spawn([command, ...args], {
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
      ...(timeout !== undefined ? { timeout } : {}),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  } catch (err) {
    return {
      code: 1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Writes a launchd property list of the JSON value, through macOS's plutil,
 * which takes JSON on stdin.
 */
export async function writePlist(file: string, value: object): Promise<void> {
  const child = Bun.spawn(
    ["/usr/bin/plutil", "-convert", "xml1", "-o", file, "-"],
    {
      stdin: new TextEncoder().encode(JSON.stringify(value)),
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const [stderr, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`plutil failed: ${stderr.trim()}`);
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
