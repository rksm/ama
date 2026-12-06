// An agent's project in the notes (ORG-NOTES.org, "Agents", D11 to D15). A
// project has a key: the repo's default remote in normal form, else the main
// repo's path, so that worktrees share one key, else the agent's folder. A
// file belongs to every project that one of its lines #+ama_project: names.
// An agent's note goes into its project's file, and a project without one
// gets agents/<project>/ama.org at its first note.

import { dirname } from "node:path";
import type { Env } from "../runner/paths.ts";
import type { Org } from "../shared/org.ts";
import { machineNotes, readNotes } from "./machine.ts";

/** The project's key of the folder `cwd` (D11). */
export async function projectKey(cwd: string): Promise<string> {
  const git = async (...args: string[]): Promise<string | null> => {
    const child = Bun.spawn(["git", "-C", cwd, ...args], {
      env: process.env,
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(child.stdout).text();
    return (await child.exited) === 0 ? out.trim() : null;
  };
  const remotes = await git("remote");
  // Outside a repo, or without git.
  if (remotes === null) return cwd;
  const names = remotes.split("\n").filter(Boolean);
  const remote = names.includes("origin") ? "origin" : names[0];
  const url = remote && (await git("remote", "get-url", remote));
  if (url) return remoteKey(url);
  const common = await git(
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  return common ? dirname(common) : cwd;
}

/**
 * A remote's URL in normal form: its host and its path, without a user, a
 * port, and the ending .git, as github.com/rksm/all-my-agents for both
 * git@github.com:rksm/all-my-agents.git and its https:// URL. A remote that
 * is a folder keeps its path.
 */
export function remoteKey(url: string): string {
  let key = url;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    const parsed = new URL(url);
    key =
      parsed.protocol === "file:"
        ? parsed.pathname
        : `${parsed.hostname}${parsed.pathname}`;
  } else {
    // The form of scp, user@host:path, whose host holds no slash.
    const scp = /^(?:[^@/]+@)?([^:/]+):(.*)$/.exec(url);
    if (scp) key = `${scp[1]}/${scp[2]}`;
  }
  return key.replace(/\/+$/, "").replace(/\.git$/, "");
}

/**
 * The file that a project gets at its first note (D13), under agents/ (O11):
 * the key's parts between slashes, without empty ones, and each part that
 * starts with a dot with a "_" before it, since the folder's walk passes
 * by a name with a dot first. So the key /home/sample/.emacs.d has the file
 * agents/home/sample/_.emacs.d/ama.org.
 */
export function projectPath(key: string): string {
  const parts = key
    .split("/")
    .filter(Boolean)
    .map((part) => (part.startsWith(".") ? `_${part}` : part));
  return ["agents", ...parts, "ama.org"].join("/");
}

/** The paths of the project's files (D12), in the paths' order. */
export function projectFiles(notes: Map<string, Org>, key: string): string[] {
  return [...notes]
    .filter(([, org]) => org.projects.includes(key))
    .map(([path]) => path);
}

/** The most headings that the list at an agent's start names. */
const START_CAP = 30;

/**
 * The list of the project's notes at an agent's start (D15): the files and
 * their titles, as of the start, with a cap. Empty for a project without
 * notes.
 */
export function startList(notes: Map<string, Org>, key: string): string {
  const lines: string[] = [];
  let left = START_CAP;
  let more = 0;
  for (const path of projectFiles(notes, key)) {
    const headings = notes.get(path)?.headings ?? [];
    if (!headings.length) continue;
    if (left <= 0) {
      more += headings.length;
      continue;
    }
    lines.push(`${path}:`);
    for (const heading of headings) {
      if (left > 0)
        lines.push(`${"  ".repeat(heading.level - 1)}- ${heading.title}`);
      else more++;
      left--;
    }
  }
  if (!lines.length) return "";
  if (more) lines.push(`… and ${more} more.`);
  return [
    `The notes of your project ${key}, as of your start (\`ama notes list\` shows them as they are now):`,
    ...lines,
  ].join("\n");
}

/**
 * The list at the start of an agent in the folder `cwd` (D15), from the
 * notes folder of this machine, or empty without one. It never fails, since
 * an agent starts without it too.
 */
export async function startNotes(cwd: string, env: Env): Promise<string> {
  try {
    const folder = await machineNotes(env);
    if (typeof folder === "string") return "";
    const notes = await readNotes(folder, () => {});
    return startList(notes, await projectKey(cwd));
  } catch {
    return "";
  }
}
