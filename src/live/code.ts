// The live code (BRIEF.org, "The live commit, the snapshots, and the apply").
// The folder code/ under the state folder holds a snapshot of each commit
// that went live, and links that name a commit by its snapshot's folder:
// current, which the launcher ama runs (nix/launcher.sh), last-good, the
// last commit that passed its health check, and here, a commit that an
// apply with --here keeps off the other machines. After a failed run of the
// service, nix/rollback.sh turns current back to last-good. The bare repo
// code/repo.git holds the commits that went live on this machine, for the
// live sync (BRIEF.org, "Live sync").

import { existsSync, readFileSync, readlinkSync } from "node:fs";
import {
  mkdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { type Env, stateDir } from "../runner/paths.ts";
import { errorMessage } from "../shared/errors.ts";

export type Pointer = "current" | "last-good" | "here";

/** The file in a snapshot that names its commit. */
const COMMIT_FILE = "commit";

/** What git archive puts into a snapshot: what the code reads when it runs. */
const SNAPSHOT_PATHS = ["src", "package.json", "tsconfig.json"];

export function codeDir(env: Env): string {
  return join(stateDir(env), "code");
}

/** The lock file serializing apply, undo, take, and snapshot pruning on this machine. */
export function lockFile(env: Env): string {
  return join(codeDir(env), "lock");
}

/**
 * The bare repo of the commits that went live on this machine, made at its
 * first use. Its branch live names last-good, and the live sync pushes
 * another machine's live commit into it. It sits in the state folder, so
 * it stays this machine's own, also where Syncthing syncs the checkout.
 */
export async function liveRepo(env: Env): Promise<string> {
  const repo = join(codeDir(env), "repo.git");
  if (existsSync(repo)) return repo;
  await mkdir(codeDir(env), { recursive: true });
  const next = `${repo}.${process.pid}.new`;
  await rm(next, { recursive: true, force: true });
  await run(["git", "init", "--quiet", "--bare", next], "/", env);
  try {
    await rename(next, repo);
  } catch (err) {
    // Another process made it meanwhile.
    await rm(next, { recursive: true, force: true });
    if (!existsSync(repo)) throw err;
  }
  return repo;
}

/** The commit that the pointer names, or null when it is not there. */
export function readPointer(env: Env, pointer: Pointer): string | null {
  try {
    return readlinkSync(join(codeDir(env), pointer));
  } catch {
    return null;
  }
}

/**
 * Moves the pointer to the commit with one rename, so that the launcher reads
 * the old commit or the new one. Null removes it.
 */
export async function movePointer(
  env: Env,
  pointer: Pointer,
  commit: string | null,
): Promise<void> {
  const file = join(codeDir(env), pointer);
  if (commit === null) {
    await rm(file, { force: true });
    return;
  }
  const next = `${file}.${process.pid}.new`;
  await rm(next, { force: true });
  await symlink(commit, next);
  await rename(next, file);
}

/**
 * Bun on the snapshot that current names, as the launcher runs it, or null
 * without one. A runner's holder starts each logic with it, so a reload
 * takes the live commit.
 */
export function liveMain(env: Env): string[] | null {
  const commit = readPointer(env, "current");
  const main = commit && join(codeDir(env), commit, "src", "main.ts");
  // A compiled ama is no Bun: the launcher names its Bun.
  const bun = import.meta.path.startsWith("/$bunfs/")
    ? env.AMA_BUN || Bun.which("bun", { PATH: env.PATH ?? "" })
    : process.execPath;
  return main && bun && existsSync(main) ? [bun, main] : null;
}

/**
 * The code that this process runs: the commit of its snapshot, or else the
 * executable's path, which names a package's build by its store path.
 */
export const runningCode: string = (() => {
  try {
    const file = new URL(`../../${COMMIT_FILE}`, import.meta.url);
    return readFileSync(file, "utf8").trim();
  } catch {
    return process.execPath;
  }
})();

/**
 * Makes the snapshot code/<commit>/ of the repo's commit, unless it is there:
 * the commit's source, a file that names the commit, and a link to the
 * node_modules of its bun.lock. A snapshot appears with one rename, so the
 * launcher never runs half of one.
 */
export async function snapshot(
  repo: string,
  commit: string,
  env: Env,
): Promise<string> {
  const dir = join(codeDir(env), commit);
  if (existsSync(dir)) {
    // Refresh the snapshot's timestamp when reused so retention counts from its last use.
    const now = new Date();
    await utimes(dir, now, now).catch(() => {});
    return dir;
  }
  const modules = await installModules(repo, commit, env);
  const next = `${dir}.${process.pid}.new`;
  await rm(next, { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  const archive = ["git", "archive", commit, ...SNAPSHOT_PATHS];
  const tarball = await tryRun(archive, repo, env);
  if (tarball.code !== 0) throw new Error(failure(archive, tarball));
  await run(["tar", "-x", "-C", next], repo, env, tarball.bytes);
  await writeFile(join(next, COMMIT_FILE), `${commit}\n`);
  await symlink(
    join("..", "modules", modules, "node_modules"),
    join(next, "node_modules"),
  );
  await rename(next, dir);
  return dir;
}

/**
 * Installs the runtime dependencies of the commit's bun.lock into
 * code/modules/<hash of bun.lock>/, once per lock, and returns the hash.
 */
async function installModules(
  repo: string,
  commit: string,
  env: Env,
): Promise<string> {
  const hash = (
    await git(repo, ["rev-parse", `${commit}:bun.lock`], env)
  ).trim();
  const dir = join(codeDir(env), "modules", hash);
  if (existsSync(dir)) return hash;
  const next = `${dir}.${process.pid}.new`;
  await rm(next, { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  for (const file of ["package.json", "bun.lock"]) {
    await writeFile(
      join(next, file),
      await git(repo, ["show", `${commit}:${file}`], env),
    );
  }
  // The flags of nix/package.nix: what the code needs to run, and no more.
  // Bun by name: a compiled ama runs no Bun commands.
  await run(
    [
      "bun",
      "install",
      "--frozen-lockfile",
      "--production",
      "--ignore-scripts",
      "--omit",
      "optional",
      "--no-progress",
    ],
    next,
    env,
  );
  await rename(next, dir);
  return hash;
}

/** Whether `ancestor` is `commit` or one of its ancestors in the repo. False also when the repo lacks either. */
export async function isAncestor(
  repo: string,
  ancestor: string,
  commit: string,
  env: Env,
): Promise<boolean> {
  const check = ["git", "merge-base", "--is-ancestor", ancestor, commit];
  return (await tryRun(check, repo, env)).code === 0;
}

/** Runs git in the repo and returns its output. A failure throws with git's message. */
export function git(repo: string, args: string[], env: Env): Promise<string> {
  return run(["git", ...args], repo, env);
}

/** Runs a command in `cwd` and returns its output. A failure throws with its output. */
export async function run(
  command: string[],
  cwd: string,
  env: Env,
  stdin?: Uint8Array,
): Promise<string> {
  const result = await tryRun(command, cwd, env, stdin);
  if (result.code !== 0) throw new Error(failure(command, result));
  return result.stdout;
}

function failure(
  command: string[],
  result: { stdout: string; stderr: string },
): string {
  return `${command.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`;
}

/** Runs a command in `cwd`, whatever its exit code. */
export async function tryRun(
  command: string[],
  cwd: string,
  env: Env,
  stdin?: Uint8Array,
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  bytes: Uint8Array;
}> {
  try {
    const child = Bun.spawn(command, {
      cwd,
      env: env as Record<string, string>,
      stdin: stdin ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [bytes, stderr, code] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout: new TextDecoder().decode(bytes), stderr, bytes };
  } catch (err) {
    // Bun.spawn throws for a program that is not on the PATH, which a shell
    // answers with 127.
    const stderr = errorMessage(err);
    return { code: 127, stdout: "", stderr, bytes: new Uint8Array() };
  }
}
