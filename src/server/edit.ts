// C-g in the prompt box: the server opens the prompt in Robert's $EDITOR and
// sends the text back once the editor exits. The editor runs on this
// machine, wherever the browser runs. Robert's $EDITOR is emacsclient, which
// opens the file in his running Emacs and waits for C-x #.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { errorMessage } from "../herdr/client.ts";
import { errorResponse } from "./checks.ts";

/**
 * The command that runs the editor, without the files, which come as its
 * last arguments. The editor is a command line, as $EDITOR is: the shell
 * splits it into words. config.yaml's file-opener is one too.
 */
export function editorCommand(editor: string): string[] {
  return ["sh", "-c", `${editor} "$@"`, "editor"];
}

/** How long the editor has to fail, in milliseconds, before openInEditor says that the files are open. */
const EDITOR_WAIT_MS = 1000;

/**
 * Opens files in the editor without waiting for it to exit: Robert's
 * emacsclient waits for C-x #. Returns the error of an editor that fails at
 * once, or null.
 */
export async function openInEditor(
  editor: string,
  files: string[],
): Promise<string | null> {
  const proc = Bun.spawn([...editorCommand(editor), ...files], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const code = await Promise.race([proc.exited, Bun.sleep(EDITOR_WAIT_MS)]);
  if (typeof code !== "number" || code === 0) return null;
  const error = (await new Response(proc.stderr).text()).trim();
  return `the editor failed: ${error || `it exited with ${code}`}`;
}

/**
 * Writes the text to a .md file, runs the editor on it, and returns the
 * file's text once the editor exits. Throws with the editor's error output
 * when it fails.
 */
export async function editText(editor: string, text: string): Promise<string> {
  // In the user's runtime dir, which Robert's Emacs can read.
  const dir = await mkdtemp(
    join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "herdr-dashboard-prompt-"),
  );
  const file = join(dir, "prompt.md");
  try {
    await writeFile(file, text);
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
    // An editor ends a saved file with a line break, which a prompt does not need.
    return (await readFile(file, "utf8")).replace(/\n+$/, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
