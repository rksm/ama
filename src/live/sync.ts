// The live sync (BRIEF.org, "Live sync"): at each connect to another
// machine, the dashboard brings it to the live commit that the dashboard
// runs. It pushes the commit over SSH into the machine's repo of live
// commits (`ama live repo`), and runs `ama live take` there, which makes the
// commit live if the commit holds what the machine runs. Each apply
// restarts the server, which connects again, so an apply reaches every
// machine that is online, and a machine that comes online later catches up.

import { hostname } from "node:os";
import { shellQuote } from "../conversation/read.ts";
import type { Env } from "../runner/paths.ts";
import {
  CommandFailed,
  type MachineClient,
  type Target,
} from "../server/machine.ts";
import { liveRepo, readPointer, runningCode, tryRun } from "./code.ts";

/** How long a new server waits for its apply to pass, which restarted it. */
const PASS_MS = 120_000;
/**
 * How long a take may run: it may wait for the machine's own apply, and
 * install a new bun.lock's modules, before its health checks.
 */
const TAKE_MS = 600_000;
/** How often, and how far apart, the sync asks for the machine's repo. */
const REPO_TRIES = 4;
const REPO_RETRY_MS = 20_000;

/**
 * Brings the machine to this server's live commit. Returns the last line of
 * the machine's take, or null when this server has no commit to bring or
 * the machine stays out. Throws with what failed.
 *
 * lessismore: a commit whose take failed is tried again at the next
 * connect, which restarts the machine's dashboard twice. Revisit when a
 * machine's connection breaks often while such a commit runs.
 */
export async function syncLive(
  target: Target,
  client: MachineClient,
  env: Env,
): Promise<string | null> {
  const ssh = target.ssh;
  if (!ssh || !target.live) return null;
  const commit = await passedCommit(env);
  if (!commit) return null;
  const repo = (await repoOf(client)).trim();
  // git runs the prefix's ssh with its options, and so shares the
  // dashboard's connection to the machine.
  const push = await tryRun(
    [
      "git",
      "push",
      "--quiet",
      "--force",
      `${ssh.at(-1)}:${repo}`,
      `${commit}:refs/remotes/${hostname()}/live`,
    ],
    await liveRepo(env),
    { ...env, GIT_SSH_COMMAND: ssh.slice(0, -1).map(shellQuote).join(" ") },
  );
  if (push.code !== 0) {
    throw new Error(`the push into ${repo} failed: ${push.stderr.trim()}`);
  }
  const said = await client.run(["live", "take", commit], "", TAKE_MS);
  return said.trim().split("\n").at(-1) ?? "";
}

/**
 * The path of the machine's repo of live commits. Right after a server's
 * start, its pages and its connects open many SSH sessions at once, and a
 * machine's sshd refuses those over its MaxSessions, so this asks again a
 * few times.
 */
async function repoOf(client: MachineClient): Promise<string> {
  for (let tries = 1; ; tries++) {
    try {
      return await client.run(["live", "repo"]);
    } catch (err) {
      if (!(err instanceof CommandFailed)) throw err;
      // An older ama refuses the command, or the --session that the
      // client adds.
      if (/^ama live: (no command|Unknown option)/.test(err.message)) {
        throw new Error(
          `its ama has no live sync yet (${err.message.split("\n")[0]}); deploy it there once`,
        );
      }
      if (tries === REPO_TRIES) throw err;
    }
    await Bun.sleep(REPO_RETRY_MS);
  }
}

/**
 * The live commit that this server runs, once the apply that started it
 * passed: last-good names it then. Null for the package's build, for a
 * commit that an apply with --here keeps here, and for one that did not
 * pass within PASS_MS.
 */
async function passedCommit(env: Env): Promise<string | null> {
  if (!/^[0-9a-f]{40}$/.test(runningCode)) return null;
  for (const end = Date.now() + PASS_MS; Date.now() < end; ) {
    if (readPointer(env, "last-good") === runningCode) {
      return readPointer(env, "here") === runningCode ? null : runningCode;
    }
    await Bun.sleep(1000);
  }
  return null;
}
