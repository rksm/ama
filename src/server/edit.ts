// C-g in the prompt box: the server opens the prompt in Robert's $EDITOR and
// sends the text back once the editor exits. C-g on a block of the
// conversation page opens the block's text read-only. The editor runs on
// this machine, wherever the browser runs. Robert's $EDITOR is emacsclient,
// which opens the file in his running Emacs and waits for C-x #.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { errorMessage } from "../herdr/client.ts";
import { errorResponse } from "./checks.ts";

/**
 * The command that runs the editor, without the file, which comes as its
 * last argument. The editor is a command line, as $EDITOR is: the shell
 * splits it into words. config.yaml's file-opener is one too.
 */
export function editorCommand(editor: string): string[] {
  return ["sh", "-c", `${editor} "$1"`, "editor"];
}

/**
 * Writes the text to a .md file, runs the editor on it, and returns the
 * file's text once the editor exits. Throws with the editor's error output
 * when it fails.
 */
export async function editText(editor: string, text: string): Promise<string> {
  const dir = await textFolder();
  const file = join(dir, "prompt.md");
  try {
    await writeFile(file, text);
    await runEditor(editor, file);
    // An editor ends a saved file with a line break, which a prompt does not need.
    return (await readFile(file, "utf8")).replace(/\n+$/, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Writes the text to a read-only .md file and runs the editor on it. Robert
 * may keep a block open for hours, and a page that waited on each one would
 * run out of connections to the server. So this returns after a second, or
 * throws when the editor failed by then, and removes the file once the
 * editor exits.
 */
export async function viewText(editor: string, text: string): Promise<void> {
  const dir = await textFolder();
  const file = join(dir, "block.md");
  await writeFile(file, text, { mode: 0o444 });
  const exited = runEditor(editor, file).finally(() =>
    rm(dir, { recursive: true, force: true }),
  );
  // A later failure has no page to go to.
  exited.catch(() => {});
  await Promise.race([exited, Bun.sleep(1000)]);
}

/** A new folder in the user's runtime dir, which Robert's Emacs can read. */
function textFolder(): Promise<string> {
  return mkdtemp(
    join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "herdr-dashboard-text-"),
  );
}

/** Runs the editor on the file. Throws with its error output when it fails. */
async function runEditor(editor: string, file: string): Promise<void> {
  const proc = Bun.spawn([...editorCommand(editor), file], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [error, code] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(error.trim() || `the editor exited with ${code}`);
}

/**
 * POST /api/edit `{text}`: answers at once and sends `{text}` or `{error}`
 * once the editor exits. Robert may edit for many minutes, and a browser
 * gives up on an answer that does not start.
 */
export async function handleEditRequest(
  req: Request,
  server: Server<undefined>,
  editor: string | undefined,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  if (!editor) return errorResponse(409, "the server has no $EDITOR");
  const body = await req.json().catch(() => undefined);
  if (typeof body?.text !== "string")
    return errorResponse(400, "the body must be {text}");
  server.timeout(req, 0);
  const result = editText(editor, body.text).then(
    (text) => ({ text }),
    (err) => ({ error: `the editor failed: ${errorMessage(err)}` }),
  );
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        // JSON allows white space before the value.
        controller.enqueue(encoder.encode("\n"));
        controller.enqueue(encoder.encode(JSON.stringify(await result)));
        controller.close();
      } catch {
        // The page went away. The editor's text goes with it.
      }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * POST /api/view `{text}`: opens the text read-only in the editor (see
 * viewText) and answers `{}`, or the editor's error.
 */
export async function handleViewRequest(
  req: Request,
  editor: string | undefined,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  if (!editor) return errorResponse(409, "the server has no $EDITOR");
  const body = await req.json().catch(() => undefined);
  if (typeof body?.text !== "string")
    return errorResponse(400, "the body must be {text}");
  try {
    await viewText(editor, body.text);
    return Response.json({});
  } catch (err) {
    return errorResponse(500, `the editor failed: ${errorMessage(err)}`);
  }
}
