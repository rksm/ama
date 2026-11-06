// Opens a link to another site with the desktop's opener, such as xdg-open,
// on the server's machine, while config.yaml's open-links is "desktop" (see
// BRIEF.org, "Links"). The page opens the dashboard's own links itself. The
// files that o offers open the same way (see files.ts).

import { errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

/** How long an open waits for the opener to fail. */
const EARLY_MS = 1000;

/**
 * Runs an opener, such as xdg-open, and returns its error output when it
 * fails within a second. An opener may run on, as emacsclient does without
 * -n until Robert is done with the file, so a later failure goes unseen.
 */
export async function runOpener(
  command: string[],
): Promise<string | undefined> {
  const proc = Bun.spawn(command, {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const error = new Response(proc.stderr).text();
  const code = await Promise.race([proc.exited, Bun.sleep(EARLY_MS)]);
  if (typeof code === "number" && code !== 0)
    return (await error).trim() || `exit ${code}`;
}

/**
 * Opens the link of a POST's {url}. `opener` is the command, and the URL is
 * its last argument. It runs without a shell, and the URL starts with its
 * scheme, so the opener reads it as no option.
 */
export async function openLink(
  req: Request,
  store: Store,
  opener: string[] | undefined,
): Promise<Response> {
  if (store.getConfig().openLinks !== "desktop")
    return errorResponse(409, "config.yaml opens links in the browser");
  if (!opener) return errorResponse(409, "the server has no opener for links");
  const body = await req.json().catch(() => undefined);
  const url = URL.parse(String(body?.url ?? ""));
  if (url?.protocol !== "http:" && url?.protocol !== "https:")
    return errorResponse(400, "send {url} with an http or https URL");
  const error = await runOpener([...opener, url.href]);
  if (error) return errorResponse(502, `${opener[0]} failed: ${error}`);
  return Response.json({ url: url.href });
}
