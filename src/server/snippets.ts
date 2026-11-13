// Robert's prompt snippets (BRIEF.org, "Snippets"): the files in the folder
// "snippets" next to config.yaml, one snippet each, in the format that
// src/view/snippets.ts reads. The server reads the folder at start and again
// whenever a file in it changes. A file that does not parse is skipped, and
// the overview shows its problem in a banner.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseSnippet, type Snippet } from "../view/snippets.ts";

/** The folder's snippets, by name, and the problem of each file that was skipped, as a sentence without its period. */
export interface Snippets {
  snippets: Snippet[];
  problems: string[];
}

/** The snippets' folder for a config.yaml: "snippets" next to it. */
export function snippetsDir(configFile: string): string {
  return join(dirname(configFile), "snippets");
}

/**
 * The folder's snippet files, by name, each with a stamp that changes when
 * the file does: its size and its times, or why it cannot be read. A
 * missing folder has none. Subfolders are left out, and so are hidden files
 * and the files that Emacs keeps next to an edited one, such as "rv~",
 * "#rv#", and ".#rv".
 */
function snippetFiles(dir: string): { name: string; stamp: string }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return [];
    throw err;
  }
  return names
    .filter((name) => !/^[.#]|~$/.test(name))
    .sort()
    .flatMap((name) => {
      try {
        // A file can go away between the two reads, as on an editor's save.
        const stat = statSync(join(dir, name), { throwIfNoEntry: false });
        // The ctime also changes with the file's mode, which can make it
        // readable.
        return stat?.isFile()
          ? [{ name, stamp: `${stat.size} ${stat.mtimeMs} ${stat.ctimeMs}` }]
          : [];
      } catch (err) {
        // Such as a link that loops, or a file that the server may not
        // stat. The read then reports it.
        return [{ name, stamp: String(err) }];
      }
    });
}

/** Reads the folder's snippets. */
export function readSnippets(dir: string): Snippets {
  const snippets: Snippet[] = [];
  const problems: string[] = [];
  for (const { name } of snippetFiles(dir)) {
    const file = join(dir, name);
    try {
      snippets.push(parseSnippet(name, readFileSync(file, "utf8")));
    } catch (err) {
      const why = err instanceof Error ? err.message : err;
      problems.push(`${file}: ${why}. The dashboard skips this snippet`);
    }
  }
  snippets.sort((a, b) => a.name.localeCompare(b.name));
  return { snippets, problems };
}

/**
 * Calls `apply` with the folder's snippets now and after each change to its
 * files. Returns a function that stops the watch.
 *
 * It polls the files' stats, as watchConfig does: the folder may not exist
 * yet, and editors save by replacing a file.
 */
export function watchSnippets(
  dir: string,
  apply: (snippets: Snippets) => void,
  intervalMs = 1000,
): () => void {
  let seen: string | null = null;
  const load = () => {
    try {
      const now = JSON.stringify(snippetFiles(dir));
      if (now === seen) return;
      seen = now;
      apply(readSnippets(dir));
    } catch (err) {
      const why = err instanceof Error ? err.message : err;
      const problem = `${dir}: ${why}. The dashboard has no snippets`;
      if (problem === seen) return;
      seen = problem;
      console.error(problem);
      apply({ snippets: [], problems: [problem] });
    }
  };
  load();
  const timer = setInterval(load, intervalMs);
  return () => clearInterval(timer);
}
