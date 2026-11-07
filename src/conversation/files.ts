// The files that an agent names, such as a draft in /tmp, ~/org/notes.org, or
// src/main.ts: which of the paths that its summary or its messages name are
// files on its machine, as full paths. See BRIEF.org, "Files".

import { posix } from "node:path";
import { runScript, type Ssh, shellQuote } from "./read.ts";

/**
 * The full paths of the `paths` that name a file on the agent's machine, in
 * their order, each once. A relative path counts from the agent's working
 * directory `cwd`, and without one names no file. ~ is the machine's home
 * folder. Agents add a line to a path, as in src/main.ts:42-50 or main.ts#L42,
 * and Codex writes a file URL: these name the file. With `folders`, a folder
 * counts too, as the working directory that o offers.
 */
export async function findFiles(
  paths: readonly string[],
  cwd: string | null | undefined,
  ssh: Ssh,
  signal?: AbortSignal,
  { folders = false } = {},
): Promise<string[]> {
  const full = paths.flatMap((written) => {
    const path = written
      .replace(/^file:\/\//, "")
      .replace(/(:\d+(-\d+)?){1,2}$|#L\d+(C\d+)?(-L?\d+(C\d+)?)?$/, "");
    // A line break would split the script's output, and the shell takes no NUL.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
    if (!path || /[\x00-\x1f]/.test(path)) return [];
    if (path.startsWith("/") || path.startsWith("~/")) return [path];
    return cwd ? [posix.join(cwd, path)] : [];
  });
  if (!full.length) return [];
  const script = `for f in ${full.map(shellQuote).join(" ")}; do
  case $f in "~/"*) f="$HOME/\${f#"~/"}" ;; esac
  if [ -f "$f" ]${folders ? ' || [ -d "$f" ]' : ""}; then printf '%s\\n' "$f"; fi
done
`;
  const output = await runScript(script, ssh, signal, "checking the files");
  const found = output?.split("\n").filter(Boolean) ?? [];
  // lessismore: normalize drops ".." without following a symlinked folder
  // before it, as Emacs does. Revisit when an agent's path names the wrong file.
  return [...new Set(found.map((f) => posix.normalize(f)))];
}
