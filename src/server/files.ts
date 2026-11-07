// The files that o offers besides the links (see BRIEF.org, "Files"): the
// check of the paths that the conversation page finds in its messages, and
// the opening of a file with config.yaml's file-opener. A summary's files
// come checked from src/ai/summary.ts.

import { findFiles } from "../conversation/files.ts";
import { errorMessage, type Target } from "../herdr/client.ts";
import { sshTarget } from "../herdr/targets.ts";
import { findMachine } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import { editorCommand } from "./edit.ts";
import { runOpener } from "./links.ts";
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
 * POST /api/files/open `{machine, path}`: opens the file or folder at the
 * full path with config.yaml's file-opener. A folder is the agent's working
 * directory, which o offers last. A command line gets a remote machine's
 * file as /ssh:<SSH target>:<path>, which Emacs reads through TRAMP. The
 * desktop's opener, such as xdg-open, opens only this machine's files.
 */
export async function openFile(
  req: Request,
  store: Store,
  targets: Target[],
  opener: string[] | undefined,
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
  const desktop = fileOpener === "desktop";
  // Each takes the file as its last argument.
  const command = desktop ? opener : editorCommand(fileOpener);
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
  const error = await runOpener([...command, file]);
  if (error) return errorResponse(502, `the opener failed: ${error}`);
  return Response.json({ file });
}
