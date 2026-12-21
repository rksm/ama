// The harness's program and its environment: the unit's environment, then the
// folder's direnv environment, then the profile's variables, then the
// agent's own AMA_ variables. Later ones win. See BRIEF.org, "The runner"
// (step 4) and "direnv".

import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Env } from "./paths.ts";
import { routineConfigDir } from "./profiles.ts";
import type { Harness, Profile } from "./record.ts";

export interface HarnessSetup {
  command: string;
  env: Record<string, string>;
}

/**
 * Finds the profile's command and builds the harness's environment. Throws
 * with the reason when the command is missing or the folder's .envrc is not
 * allowed.
 */
export async function harnessSetup(options: {
  cwd: string;
  /** The runner's own environment, which is the unit's. */
  unitEnv: Env;
  harness: Harness;
  profile: Profile;
  /** AMA_AGENT, AMA_SESSION, and AMA_WORKSPACE, and for a routine's run AMA_ROUTINE_OUTBOX and AMA_ROUTINE_FOLDER. */
  agentEnv: Record<string, string>;
  log: (line: string) => void;
}): Promise<HarnessSetup> {
  const { cwd, unitEnv, harness, profile, agentEnv, log } = options;
  const PATH = unitEnv.PATH ?? "";
  // Before direnv: a dev shell puts its folders first on PATH, and could put
  // another claude or node in the profile's place.
  const command = Bun.which(profile.command, { PATH, cwd });
  if (!command) {
    throw new Error(`${profile.command} is not in the PATH: ${PATH}`);
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(unitEnv)) {
    // The variables of whoever started the runner by hand, as in a test, a
    // Herdr pane, or a Claude session, which a unit has none of, and the
    // launcher's names of the runner's own install (nix/launcher.sh).
    if (
      /^(HERDR_|CLAUDECODE$|CLAUDE_CODE_|AMA_BUILD$|AMA_BUN$|AMA_OMNI$)/.test(
        key,
      )
    ) {
      continue;
    }
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(
    await direnvChanges(cwd, env, log),
  )) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  // After direnv, since an .envrc overwrites what was set before it runs.
  Object.assign(env, profile.env, agentEnv);
  // Here, where every start, resume, and switch of the harness meets.
  const lean = routineConfigDir(harness, profile, unitEnv);
  if (lean) {
    await mkdir(lean.dir, { recursive: true });
    env[lean.variable] = lean.dir;
  }
  return { command, env };
}

/**
 * Returns true when `dir` (or an ancestor) is a git linked worktree, whose
 * `.git` entry is a regular file pointing to `gitdir: .../worktrees/...`.
 */
export async function isGitWorktree(dir: string): Promise<boolean> {
  let current = dir;
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = join(current, ".git");
    const info = await stat(dotGit).catch(() => null);
    if (info) {
      if (!info.isFile()) return false;
      const text = await readFile(dotGit, "utf8").catch(() => "");
      return /^gitdir:\s*.*[/\\]worktrees[/\\]/m.test(text);
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

/**
 * When `folder` sits inside a git worktree and direnv reports its `.envrc` as
 * unallowed (`allowed === 1`, never overriding an explicit deny `allowed === 2`),
 * runs `direnv allow` on that `.envrc` so CLI starts in freshly created
 * worktrees succeed without failing on an unallowed `.envrc`.
 */
export async function allowWorktreeEnvrc(
  folder: string,
  env: Env,
): Promise<boolean> {
  const direnv = Bun.which("direnv", { PATH: env.PATH ?? "" });
  if (!direnv) return false;
  const runEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) runEnv[k] = v;
  }
  try {
    const stdout = await run(
      [direnv, "status", "--json"],
      folder,
      runEnv,
      () => {},
    );
    const status = JSON.parse(stdout);
    const found = status?.state?.foundRC;
    if (found?.allowed !== 1 || typeof found.path !== "string") {
      return false;
    }
    const rcDir = dirname(found.path);
    if (!(await isGitWorktree(rcDir))) return false;
    await run([direnv, "allow", found.path], rcDir, runEnv, () => {});
    return true;
  } catch {
    return false;
  }
}

/** The changes of the folder's .envrc, or none. */
async function direnvChanges(
  cwd: string,
  env: Record<string, string>,
  log: (line: string) => void,
): Promise<Record<string, string | null>> {
  const direnv = Bun.which("direnv", { PATH: env.PATH ?? "" });
  // Without direnv on the machine, no .envrc was ever allowed.
  if (!direnv) return {};
  const status = JSON.parse(
    await run([direnv, "status", "--json"], cwd, env, log),
  );
  const found = status?.state?.foundRC;
  if (!found) return {};
  // direnv exec would run the command anyway for a denied file or a failing
  // .envrc, so the state decides (E10).
  if (found.allowed === 1) {
    throw new Error(
      `the folder's .envrc is not allowed: run direnv allow in ${cwd} (${found.path})`,
    );
  }
  if (found.allowed !== 0) {
    log(`direnv: ${found.path} is denied, so the harness runs without it`);
    return {};
  }
  return JSON.parse(
    (await run([direnv, "export", "json"], cwd, env, log)) || "{}",
  );
}

async function run(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  log: (line: string) => void,
): Promise<string> {
  const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  // nix-direnv's progress goes to stderr, with NUL bytes on a cold run.
  for (const line of stderr.replaceAll("\0", "").split("\n")) {
    if (line.trim()) log(`direnv: ${line}`);
  }
  if (code !== 0) throw new Error(`${argv.join(" ")} exited with ${code}`);
  return stdout;
}
