// The files that an agent names, such as a draft in /tmp, ~/org/notes.org, or
// src/main.ts: which of the paths that its summary or its messages name are
// files on its machine, as full paths. See BRIEF.org, "Files".

import { posix } from "node:path";
import { runScript, type Ssh } from "./read.ts";

// Each round of checks finds folders that the next round tries the remaining
// relative paths in. A round costs an SSH round trip on a saved machine.
const MAX_ROUNDS = 5;
// lessismore: a round checks at most this many candidates, the first paths'
// first. Revisit when a long conversation misses files that it names.
const MAX_CHECKS = 5000;

/**
 * The full paths of the `paths` that name a file on the agent's machine, in
 * their order, each once. ~ is the machine's home folder. A relative path
 * counts from the agent's working directory `cwd`, else from a folder that
 * the paths name or that holds a file they name, as in a reply that names
 * ~/notes/plan.org and then the plan.org next to it. It also counts from a
 * folder whose name is the path's first part, so that a/b.md and ~/x/a/c
 * name ~/x/a/b.md. Agents add a line to a path, as in src/main.ts:42-50 or
 * main.ts#L42, Codex writes a file URL, and an Org link adds a search
 * option, as in a.org::*Heading: these name the file. With
 * `folders`, a folder counts too, as the working directory that o offers.
 */
export async function findFiles(
  paths: readonly string[],
  cwd: string | null | undefined,
  ssh: Ssh,
  signal?: AbortSignal,
  { folders = false } = {},
): Promise<string[]> {
  const written = paths.map((path) => {
    const bare = path
      .replace(/^file:\/\//, "")
      .replace(/::.*$/, "")
      .replace(/(:\d+(-\d+)?){1,2}$|#L\d+(C\d+)?(-L?\d+(C\d+)?)?$/, "");
    // A line break would split the script's output, and the shell takes no NUL.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
    return /[\x00-\x1f]/.test(bare) ? "" : bare;
  });
  // What each path names, once found: the first match of the first round
  // that finds one.
  const named: (Found | undefined)[] = written.map(() => undefined);
  const triedBases = new Set(cwd ? [cwd] : []);
  let bases = [...triedBases];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const candidates: { index: number; path: string }[] = [];
    written.forEach((path, index) => {
      if (!path || named[index]) return;
      if (isFull(path)) {
        if (round === 0) candidates.push({ index, path });
        return;
      }
      for (const base of bases) {
        for (const full of joins(base, path)) {
          // A join can leave ~ behind, as ~/a and ../../b do.
          if (isFull(full)) candidates.push({ index, path: full });
        }
      }
    });
    if (!candidates.length) break;
    const checked = candidates.slice(0, MAX_CHECKS);
    const found = await check(
      checked.map((c) => c.path),
      ssh,
      signal,
    );
    bases = [];
    for (const { at, folder, path } of found) {
      const index = checked[at]?.index;
      if (index === undefined || named[index]) continue;
      named[index] = { folder, path };
      const base = folder ? path : posix.dirname(path);
      if (!triedBases.has(base)) {
        triedBases.add(base);
        bases.push(base);
      }
    }
    if (!bases.length) break;
  }
  const files = named.flatMap((found) =>
    found && (folders || !found.folder)
      ? // lessismore: normalize drops ".." without following a symlinked folder
        // before it, as Emacs does. Revisit when an agent's path names the wrong file.
        [posix.normalize(found.path)]
      : [],
  );
  return [...new Set(files)];
}

type Found = { folder: boolean; path: string };

/** Whether a path is full: from the root, or from ~, the home folder. */
function isFull(path: string): boolean {
  return path.startsWith("/") || path.startsWith("~/");
}

/**
 * Where a relative path may lie from a base folder: inside it, and, when
 * the folder's path holds the path's first part, from there.
 */
function joins(base: string, path: string): string[] {
  const parts = base.split("/");
  const shared = parts.lastIndexOf(path.split("/")[0] ?? "");
  const from = shared > 0 ? parts.slice(0, shared).join("/") || "/" : null;
  return [posix.join(base, path), ...(from ? [posix.join(from, path)] : [])];
}

/** Which of `paths` are files or folders on the machine, as full paths. */
async function check(
  paths: string[],
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ at: number; folder: boolean; path: string }[]> {
  if (!paths.length) return [];
  // One path per line: a long word list of a for loop takes bash 4 times as
  // long. findFiles checks only full paths, which start with / or ~, so no
  // path ends the here-document, and none holds a line break.
  const script = `at=0
while IFS= read -r f; do
  case $f in "~/"*) f="$HOME/\${f#"~/"}" ;; esac
  if [ -f "$f" ]; then printf 'f %s %s\\n' "$at" "$f"
  elif [ -d "$f" ]; then printf 'd %s %s\\n' "$at" "$f"; fi
  at=$((at + 1))
done <<'END'
${paths.join("\n")}
END
`;
  const output = await runScript(script, ssh, signal, "checking the files");
  return (output ?? "").split("\n").flatMap((line) => {
    const match = /^([fd]) (\d+) (.+)$/.exec(line);
    if (!match?.[3]) return [];
    return [{ at: Number(match[2]), folder: match[1] === "d", path: match[3] }];
  });
}
