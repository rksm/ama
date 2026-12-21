// Robert's prompt snippets (BRIEF.org, "Snippets"): the files in the folder
// "snippets" next to config.yaml, one snippet each, in the format that
// src/view/snippets.ts reads. The server reads the folder at start and again
// whenever a file in it changes. A file that does not parse is skipped, and
// the overview shows its problem in a banner. new-snippet makes a file from a
// template and opens it in Robert's $EDITOR, and edit-snippet opens files
// that exist.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorMessage } from "../shared/errors.ts";
import {
  parseSnippet,
  type Snippet,
  snippetNameProblem,
  snippetTemplate,
} from "../view/snippets.ts";
import { errorResponse } from "./checks.ts";
import { openInEditor } from "./edit.ts";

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

/**
 * POST /api/snippets `{name, text}`: makes the folder and the file `name`
 * in it from the template, with `text` as the body, and opens the file in
 * the editor. A file that exists stays as it is and opens too. Answers
 * `{file, created}` without waiting for the editor to exit: Robert's
 * emacsclient waits for C-x #. An editor that fails at once is an error.
 */
export async function handleNewSnippet(
  req: Request,
  dir: string | undefined,
  editor: string | undefined,
): Promise<Response> {
  if (!dir) return errorResponse(409, "the server has no snippets folder");
  if (!editor) return errorResponse(409, "the server has no $EDITOR");
  const body = await req.json().catch(() => undefined);
  if (typeof body?.name !== "string" || typeof body?.text !== "string")
    return errorResponse(400, "the body must be {name, text}");
  const name = body.name.trim();
  const problem = snippetNameProblem(name);
  if (problem) return errorResponse(400, problem);
  const file = join(dir, name);
  let created = true;
  try {
    await mkdir(dir, { recursive: true });
    // "wx" fails for a file that exists, so its text stays.
    await writeFile(file, snippetTemplate(name, body.text), { flag: "wx" });
  } catch (err) {
    if ((err as { code?: string }).code !== "EEXIST")
      return errorResponse(500, `${file}: ${errorMessage(err)}`);
    created = false;
  }
  const failed = await openInEditor(editor, [file]);
  if (failed) return errorResponse(500, failed);
  return Response.json({ file, created });
}

/**
 * POST /api/snippets/edit `{files}`: opens these files of the snippets'
 * folder in the editor, as handleNewSnippet does. They are the snippets'
 * file names (Snippet.file), not their names. Answers `{paths}`.
 */
export async function handleEditSnippets(
  req: Request,
  dir: string | undefined,
  editor: string | undefined,
): Promise<Response> {
  if (!dir) return errorResponse(409, "the server has no snippets folder");
  if (!editor) return errorResponse(409, "the server has no $EDITOR");
  const body = await req.json().catch(() => undefined);
  const files: unknown = body?.files;
  if (
    !Array.isArray(files) ||
    !files.length ||
    !files.every((file) => typeof file === "string")
  )
    return errorResponse(
      400,
      "the body must be {files}, with one file or more",
    );
  for (const file of files) {
    const problem = snippetNameProblem(file);
    if (problem) return errorResponse(400, problem);
    if (!existsSync(join(dir, file)))
      return errorResponse(404, `there is no snippet file ${file}`);
  }
  const paths = files.map((file) => join(dir, file));
  const failed = await openInEditor(editor, paths);
  if (failed) return errorResponse(500, failed);
  return Response.json({ paths });
}
