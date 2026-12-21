// Opens a link to another site with the desktop's opener, such as xdg-open,
// on the server's machine, while config.yaml's open-links is "desktop" (see
// BRIEF.org, "Links"). The page opens the dashboard's own links itself. The
// files that o offers open the same way (see files.ts). o's "Open in the
// browser" opens a link or a file with the desktop's default browser.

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
 * Opens the link of a POST's {url}, or with {url, browser: true} opens it
 * with `browser`, the desktop's default browser, whatever open-links says.
 * `opener` and `browser` are commands, and the URL is their last argument.
 * They run without a shell, and the URL starts with its scheme, so they
 * read it as no option.
 */
export async function openLink(
  req: Request,
  store: Store,
  opener: string[] | undefined,
  browser: string[] | undefined,
): Promise<Response> {
  const body = await req.json().catch(() => undefined);
  const inBrowser = body?.browser === true;
  if (!inBrowser && store.getConfig().openLinks !== "desktop")
    return errorResponse(409, "config.yaml opens links in the browser");
  const command = inBrowser ? browser : opener;
  if (!command) return errorResponse(409, "the server has no opener for links");
  const url = URL.parse(String(body?.url ?? ""));
  if (url?.protocol !== "http:" && url?.protocol !== "https:")
    return errorResponse(400, "send {url} with an http or https URL");
  const error = await runOpener([...command, url.href]);
  if (error) return errorResponse(502, `${command[0]} failed: ${error}`);
  return Response.json({ url: url.href });
}
