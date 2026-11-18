// A runner's systemd user unit, and whether a runner lives. Each runner runs
// as the transient unit ama-agent-<id>, which exists once in the user's
// systemd. RUNTIME.org, "The runner", says who lives, and docs/runtime/E5.org
// holds the facts about units.

import { createConnection } from "node:net";
import type { Env } from "./paths.ts";

/** The states in which the unit's main process, the runner, runs or starts. */
const LIVE_STATES = ["active", "activating", "reloading"];

/** How long a killed unit may take to go away. E5 measured 5 ms. */
const GONE_WAIT_MS = 10_000;

const unitName = (id: string) => `ama-agent-${id}.service`;

/**
 * Whether the agent's runner lives: its socket accepts a connection, or its
 * unit runs. A busy runner with a full backlog refuses connections like a
 * dead one, so only the unit tells the two apart (E5).
 */
export async function runnerLives(
  socket: string,
  id: string,
  env: Env,
): Promise<boolean> {
  return (await accepts(socket)) || (await unitRuns(id, env));
}

/** Whether the unit's main process, the runner, runs or starts. */
export async function unitRuns(id: string, env: Env): Promise<boolean> {
  return LIVE_STATES.includes(await unitState(id, env));
}

/**
 * What `systemctl --user is-active` says of the unit: active, activating,
 * deactivating, inactive, or failed. "inactive" also for a unit that is gone,
 * and on a machine without systemctl, which runs no units.
 */
async function unitState(id: string, env: Env): Promise<string> {
  return (
    (await systemctl(["is-active", unitName(id)], env)).trim() || "inactive"
  );
}

/**
 * Starts the runner `ama run <id>` as the agent's unit, with the agent's
 * folder and the variables that move the state and socket folders, since a
 * unit inherits nothing from its caller. A unit of that name that already
 * runs counts as started, so a start that is tried again starts no second
 * runner.
 */
export async function startUnit(
  id: string,
  session: string,
  cwd: string,
  env: Env,
): Promise<void> {
  const systemdRun = Bun.which("systemd-run", { PATH: env.PATH ?? "" });
  if (!systemdRun) throw new Error("systemd-run is not in the PATH");
  const vars = ["AMA_STATE_DIR", "AMA_RUNTIME_DIR"].flatMap((key) =>
    env[key] ? [`--setenv=${key}=${env[key]}`] : [],
  );
  const child = Bun.spawn(
    [
      systemdRun,
      "--user",
      "--collect",
      "--quiet",
      `--unit=${unitName(id)}`,
      `--working-directory=${cwd}`,
      ...vars,
      ...SELF,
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
  if (code === 0 || (await unitRuns(id, env))) return;
  throw new Error(`systemd-run failed: ${stderr.trim()}`);
}

/**
 * Ends the agent's unit at once, with every process in it, and waits until
 * its name is free. A plain stop waits up to 90 s for leftovers that ignore
 * SIGTERM (E5). Does nothing when no unit is there.
 */
export async function killUnit(id: string, env: Env): Promise<void> {
  if ((await unitState(id, env)) === "inactive") return;
  await systemctl(["kill", "--signal=KILL", unitName(id)], env);
  const deadline = Date.now() + GONE_WAIT_MS;
  while ((await unitState(id, env)) !== "inactive") {
    if (Date.now() > deadline) {
      throw new Error(`the unit ${unitName(id)} does not go away`);
    }
    await Bun.sleep(20);
  }
}

/** Sends SIGTERM to the runner alone, which then closes the agent. */
export async function terminateRunner(id: string, env: Env): Promise<void> {
  await systemctl(
    ["kill", "--kill-whom=main", "--signal=TERM", unitName(id)],
    env,
  );
}

/** The last lines that the unit wrote to the journal, such as a runner's failure before its log. */
export async function journal(id: string, env: Env): Promise<string> {
  const journalctl = Bun.which("journalctl", { PATH: env.PATH ?? "" });
  if (!journalctl) return "";
  const child = Bun.spawn(
    [journalctl, "--user", "-u", unitName(id), "-n", "20", "-o", "cat"],
    { env: env as Record<string, string>, stdout: "pipe", stderr: "ignore" },
  );
  return (await new Response(child.stdout).text()).trim();
}

/**
 * How a unit runs this code: the compiled executable by its full store path,
 * which it keeps while it runs, or Bun with main.ts in a checkout.
 */
const SELF = import.meta.path.startsWith("/$bunfs/")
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

function accepts(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = createConnection(socket);
    conn.once("connect", () => {
      conn.destroy();
      resolve(true);
    });
    conn.once("error", () => resolve(false));
  });
}
