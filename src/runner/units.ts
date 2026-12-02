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

import { existsSync, readFileSync, rmdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { agentDir, type Env, sessionPaths, socketFile } from "./paths.ts";
import { type AgentRecord, RECORD, readRecord } from "./record.ts";

/** macOS runs each runner as a launchd job, and Linux as a systemd user unit. */
const LAUNCHD = process.platform === "darwin";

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
 * to start it for the first time, and "failed" when it stays loaded without
 * a process, as after a holder that crashed, or a program that launchd could
 * not start and tries again (E11).
 */
export async function unitState(
  session: string,
  id: string,
  env: Env,
): Promise<string> {
  if (LAUNCHD) {
    const { stdout } = await launchctl(["print", job(session, id)], env);
    // Its own lines come first, at one tab, before those of its parts.
    const state = /^\tstate = (.*)$/m.exec(stdout)?.[1];
    if (state === undefined) return "inactive";
    if (state === "running") return "active";
    const ran = !/^\tlast exit code = \(never exited\)$/m.test(stdout);
    return state === "spawn scheduled" && !ran ? "activating" : "failed";
  }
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
  const vars = Object.fromEntries(
    [
      "AMA_STATE_DIR",
      "AMA_RUNTIME_DIR",
      "AMA_BOOT_ID",
      "AMA_BUILD",
      "AMA_BUN",
      "AMA_OMNI",
    ]
      .filter((key) => env[key])
      .map((key) => [key, env[key] as string]),
  );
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
  await cgroupFree(session, id, env);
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
    await launchctl(["bootout", job(session, id)], env);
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
    await launchctl(["bootout", job(session, id)], env);
  }
}

/**
 * Ends the agent's unit at once, with every process in it, and waits until
 * systemd or launchd has let it go. A start waits for its cgroup
 * (cgroupFree). A plain stop waits up to 90 s for leftovers that ignore
 * SIGTERM (E5). On macOS, a process that left the job's process group
 * outlives the kill. Does nothing when no unit is there.
 */
export async function killUnit(
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  if ((await unitState(session, id, env)) === "inactive") return;
  if (LAUNCHD) {
    // The holder leads the job's process group, and launchd would send the
    // rest of it only SIGTERM, which a logic that hangs never takes (E11).
    // So the whole group goes, and the bootout frees the name.
    const { stdout } = await launchctl(["print", job(session, id)], env);
    const pid = /^\tpid = (\d+)$/m.exec(stdout)?.[1];
    if (pid) {
      try {
        process.kill(-Number(pid), "SIGKILL");
      } catch {
        // It ended meanwhile.
      }
    }
    await launchctl(["bootout", job(session, id)], env);
  } else {
    await systemctl(["kill", "--signal=KILL", unitName(session, id)], env);
  }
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
 * unit. A new run with the same name joins that cgroup. In the journal,
 * such a run died by SIGKILL at once, with the old run's CPU time. This
 * removes an empty one. The unit starts in app.slice (startUnit's --slice),
 * so the path of its cgroup holds also after systemd has forgotten the unit.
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

/** Sends SIGTERM to the runner alone, which then closes the agent. */
export async function terminateRunner(
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  if (LAUNCHD) {
    await launchctl(["kill", "SIGTERM", job(session, id)], env);
    return;
  }
  await systemctl(
    ["kill", "--kill-whom=main", "--signal=TERM", unitName(session, id)],
    env,
  );
}

/** The file in the agent's folder that takes a launchd job's output. */
const JOB_LOG = "launchd.log";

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

/** The agent's job in launchd: user/<uid>/<label>. */
const job = (session: string, id: string) =>
  `user/${process.getuid?.()}/${unitName(session, id)}`;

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
): Promise<{ code: number; stdout: string; stderr: string }> {
  const command = Bun.which("launchctl", { PATH: env.PATH ?? "" });
  if (!command) {
    return { code: 127, stdout: "", stderr: "launchctl is not in the PATH" };
  }
  const child = Bun.spawn([command, ...args], {
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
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
