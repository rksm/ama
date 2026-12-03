// The files that o offers besides the links (see BRIEF.org, "Files"): the
// check of the paths that the conversation page finds in its messages, and
// the opening of a file with config.yaml's file-opener. A summary's files
// come checked from src/ai/summary.ts. C-c ' on a conversation block opens the
// block's text as a file with config.yaml's conversation.block-viewer. The
// prompt box's complete-file lists the files in the agent's working
// directory, and the Start dialog's folder field the folders under the home
// folder.

import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFiles } from "../conversation/files.ts";
import { runScript, shellQuote } from "../conversation/read.ts";
import { errorMessage } from "../shared/errors.ts";
import { findMachine } from "../view/view.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { editorCommand } from "./edit.ts";
import { runOpener } from "./links.ts";
import { sshTarget, type Target } from "./machine.ts";
import type { Store } from "./state.ts";

/** The most paths that one check takes. The page sends the newest first. */
const MAX_PATHS = 500;

/** The target that a request's `machine` names, by its ID or its label. */
function machineOf(body: unknown, targets: Target[]): Target | undefined {
  const machine = (body as { machine?: unknown } | null)?.machine;
  return typeof machine === "string"
    ? findMachine(targets, machine)
    : undefined;
}

/**
 * POST /api/files `{machine, cwd, paths}`: the full paths of those paths
 * that name a file on the machine, as findFiles reads them, as `{files}`.
 * `cwd` is the agent's working directory, or null. While config.yaml turns
 * open-files off, it checks none.
 */
export async function checkFiles(
  req: Request,
  store: Store,
  targets: Target[],
): Promise<Response> {
  const body = await req.json().catch(() => undefined);
  const target = machineOf(body, targets);
  if (!target) return errorResponse(404, "no such machine");
  const { cwd, paths } = body;
  if (
    (cwd !== null && typeof cwd !== "string") ||
    !Array.isArray(paths) ||
    !paths.every((p) => typeof p === "string")
  ) {
    return errorResponse(400, "send {machine, cwd, paths}");
  }
  if (!store.getConfig().openFiles) return Response.json({ files: [] });
  try {
    const files = await findFiles(
      paths.slice(0, MAX_PATHS),
      cwd,
      target.ssh,
      req.signal,
    );
    return Response.json({ files });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * POST /api/files/open `{machine, path, line?}`: opens the file or folder at
 * the full path with config.yaml's file-opener, or with `browser: true` with
 * `browser`, the desktop's default browser. A folder is the agent's working
 * directory, which o offers last. A command line gets a remote machine's
 * file as /ssh:<SSH target>:<path>, which Emacs reads through TRAMP, and a
 * line as `+<line>` before the file, as Emacs and vi read it. The desktop's
 * opener, such as xdg-open, and its browser open only this machine's files,
 * and know no line.
 */
export async function openFile(
  req: Request,
  store: Store,
  targets: Target[],
  opener: string[] | undefined,
  browser: string[] | undefined,
): Promise<Response> {
  const { openFiles, fileOpener } = store.getConfig();
  if (!openFiles) return errorResponse(409, "config.yaml turns open-files off");
  const body = await req.json().catch(() => undefined);
  const target = machineOf(body, targets);
  if (!target) return errorResponse(404, "no such machine");
  const path = body.path;
  if (typeof path !== "string" || !path.startsWith("/")) {
    return errorResponse(400, "send {machine, path} with a full path");
  }
  const line = body.line;
  if (
    line !== undefined &&
    !(typeof line === "number" && Number.isInteger(line) && line >= 1)
  )
    return errorResponse(400, "line must be a positive whole number");
  const inBrowser = body.browser === true;
  const desktop = inBrowser || fileOpener === "desktop";
  // Each takes the file as its last argument.
  const command = inBrowser
    ? browser
    : desktop
      ? opener
      : editorCommand(fileOpener);
  if (!command) return errorResponse(409, "the server has no opener for files");
  if (desktop && target.ssh)
    return errorResponse(
      409,
      `the desktop opens only this machine's files, not those of ${target.label}. config.yaml's file-opener can name a command that does, such as emacsclient -n`,
    );
  // The file may have gone since the check, and an editor opens a missing
  // file as a new one.
  let found: string | undefined;
  try {
    [found] = await findFiles([path], null, target.ssh, req.signal, {
      folders: true,
    });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (!found)
    return errorResponse(404, `${target.label} has no file or folder ${path}`);
  const host = sshTarget(target);
  const file = host ? `/ssh:${host}:${found}` : found;
  const error = await runOpener(
    !desktop && line !== undefined
      ? [...command, `+${line}`, file]
      : [...command, file],
  );
  if (error) return errorResponse(502, `the opener failed: ${error}`);
  return Response.json({ file });
}

/** The most files that one listing reads. */
const MAX_LISTED = 50_000;

/**
 * GET /api/agents/<machine>/<pane>/files: the files in the agent's working
 * directory and below it, and their folders, as paths relative to it, for
 * complete-file in the prompt box. A folder's path ends with "/" and
 * comes before its files. In a git repository, git lists the files and
 * leaves out those that .gitignore names. Elsewhere, find lists them and
 * leaves out hidden ones. With `?folder=/…/`, an absolute path, it lists
 * only what that folder holds, hidden files too, as absolute paths, for an
 * path that starts with "/". The folder may also start with "~/" or with
 * an environment variable, as "$HOME/", and its paths keep that start. With
 * `?folder=$`, it lists the environment variables that name a file or a
 * folder, as "$NAME" and "$NAME/".
 */
export async function listFiles(
  req: Request,
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const folder = new URL(req.url).searchParams.get("folder");
  if (folder !== null) {
    if (folder !== "$" && !FOLDER.test(folder))
      return errorResponse(
        400,
        'folder must be "$", or start with "/", "~/", or "$NAME/" and end in /',
      );
    return listFolder(req, folder, found.target);
  }
  const { cwd } = found.agent.record;
  if (!cwd) return Response.json([]);
  // core.quotePath=false keeps a path with letters such as "é" as it is.
  // lessismore: find stops after the first files in its walk, so in a large
  // folder such as ~ the deeper ones of some subfolders are missing. Revisit
  // when the completion misses files that Robert looks for.
  const script = `cd ${shellQuote(cwd)} || exit 1
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -c core.quotePath=false ls-files --cached --others --exclude-standard
else
  find . -mindepth 1 -name '.*' -prune -o -type f -print | cut -c3-
fi | head -n ${MAX_LISTED}
`;
  let output: string | null;
  try {
    output = await runScript(
      script,
      found.target.ssh,
      req.signal,
      "listing the files",
    );
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  const paths = new Set<string>();
  for (const file of (output ?? "").split("\n")) {
    if (!file) continue;
    for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1))
      paths.add(file.slice(0, at + 1));
    paths.add(file);
  }
  return Response.json([...paths]);
}

/** A folder for `?folder=`: its start, "/", "~/", or "$NAME/", and the rest. */
const FOLDER = /^(\/|~\/|\$([A-Za-z_][A-Za-z0-9_]*)\/)(.*\/)?$/;

/**
 * What one folder holds on a machine, as paths that start as the folder
 * does, a folder's with a "/" at the end. A folder that does not exist
 * holds nothing, and so does one under an unset variable. The folder "$"
 * holds the variables whose values are absolute paths of files or folders.
 */
// lessismore: the variables are those of the shell that the server starts
// on the machine, here the server's own and over SSH a login's, not the
// agent's. Revisit when Robert misses a variable that only an agent has.
async function listFolder(
  req: Request,
  folder: string,
  target: Target,
): Promise<Response> {
  const [, start, name, rest = ""] = FOLDER.exec(folder) ?? [];
  // The shell expands "~" and the variable, and only these. An unset or
  // empty variable would leave "/" and the rest, so it holds nothing.
  let cd = shellQuote(folder);
  if (start === "~/") cd = `~/${shellQuote(rest)}`;
  if (name) cd = `"$${name}"/${shellQuote(rest)}`;
  const unset = name ? `[ -n "$${name}" ] || exit 1\n` : "";
  // The pattern ".*" also gives "." and "..", and a pattern that matches
  // nothing stays as it is, so the loop skips names that name no file.
  let script = `${unset}cd ${cd} 2>/dev/null || exit 1
for name in * .*; do
  case $name in .|..) continue ;; esac
  if [ -d "$name" ]; then printf '%s/\\n' "$name"
  elif [ -e "$name" ] || [ -L "$name" ]; then printf '%s\\n' "$name"
  fi
done | head -n ${MAX_LISTED}
`;
  // printenv reads a value that holds a newline whole. A line of such a
  // value that looks like a variable names none, so it fails the tests.
  // PWD, OLDPWD, and _ belong to the shell, not to the agent.
  if (folder === "$")
    script = `env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=\\/.*/\\1/p' | sort -u |
while read -r name; do
  case $name in PWD|OLDPWD|_) continue ;; esac
  value=$(printenv "$name")
  if [ -d "$value" ]; then printf '$%s/\\n' "$name"
  elif [ -e "$value" ]; then printf '$%s\\n' "$name"
  fi
done
`;
  let output: string | null;
  try {
    output = await runScript(
      script,
      target.ssh,
      req.signal,
      "listing the folder",
    );
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  const names = (output ?? "").split("\n").filter(Boolean);
  if (folder === "$") return Response.json(names);
  return Response.json(names.map((name) => folder + name));
}

/**
 * GET /api/folders/<machine>: the machine's home folder, and the folders
 * under it as "~/…/", for the completion of the Start dialog's folder field,
 * as `{home, folders}`. It lists 5 levels, which takes about 0.1 s for 30,000
 * folders, and leaves out hidden folders, node_modules, and target, with
 * what they hold.
 */
export async function listFolders(
  req: Request,
  machine: string,
  targets: Target[],
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const target = findMachine(targets, machine);
  if (!target) return errorResponse(404, `no machine ${machine}`);
  // find fails on a folder that it may not read, but lists the others.
  const script = `cd || exit 1
pwd
find . -mindepth 1 -maxdepth 5 \\( -name '.*' -o -name node_modules -o -name target \\) -prune -o -type d -print 2>/dev/null | head -n ${MAX_LISTED}
`;
  let output: string | null;
  try {
    output = await runScript(
      script,
      target.ssh,
      req.signal,
      "listing the folders",
    );
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  const [home = "", ...paths] = (output ?? "").split("\n");
  if (!home) return errorResponse(502, `${target.label} has no home folder`);
  const folders = paths.filter(Boolean).map((p) => `~${p.slice(1)}/`);
  return Response.json({ home, folders });
}

/** How long a block's file stays, for its viewer. */
const BLOCK_MS = 24 * 60 * 60 * 1000;

/**
 * POST /api/blocks/open `{text}`: writes a conversation block's text to a
 * read-only .md file on this machine and opens it with config.yaml's
 * conversation.block-viewer. A viewer such as emacsclient -n returns at
 * once, so the server cannot tell when it is done with the file. It deletes
 * the files that are older than a day instead, at each open.
 */
export async function openBlock(
  req: Request,
  store: Store,
  opener: string[] | undefined,
): Promise<Response> {
  const { blockViewer } = store.getConfig().conversation;
  const body = await req.json().catch(() => undefined);
  if (typeof body?.text !== "string")
    return errorResponse(400, "the body must be {text}");
  // Each takes the file as its last argument.
  const command =
    blockViewer === "desktop" ? opener : editorCommand(blockViewer);
  if (!command)
    return errorResponse(409, "the server has no opener for blocks");
  // In the user's runtime dir, which Robert's Emacs can read.
  const folder = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "ama-blocks");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const name of await readdir(folder)) {
    const old = join(folder, name);
    // Another open may have deleted it meanwhile.
    const info = await stat(old).catch(() => null);
    if (info && Date.now() - info.mtimeMs > BLOCK_MS)
      await rm(old, { force: true });
  }
  const file = join(folder, `block-${crypto.randomUUID().slice(0, 8)}.md`);
  await writeFile(file, body.text, { mode: 0o444 });
  const error = await runOpener([...command, file]);
  if (error) return errorResponse(502, `the viewer failed: ${error}`);
  return Response.json({ file });
}
