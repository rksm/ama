// A file that the dashboard writes into a machine's runtime folder, so that
// the agents there read it without asking a dashboard: quota.json, the
// latest quota snapshot, and notes.json, the notes folder
// (src/notes/machine.ts). A write replaces the whole file by a rename.

import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runScript } from "../conversation/read.ts";
import { type Env, runtimeDir } from "../runner/paths.ts";
import type { Target } from "./machine.ts";

/**
 * Writes `line`, one line of JSON, as the file `name` of the target's
 * runtime folder. On another machine the folder follows the rule of
 * runtimeDir there.
 */
export async function writeRuntimeFile(
  target: Target,
  name: string,
  line: string,
  env: Env = process.env,
): Promise<void> {
  if (target.ssh === null) {
    const dir = runtimeDir(env);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `${name}.${process.pid}.${crypto.randomUUID()}`);
    await writeFile(tmp, `${line}\n`, { mode: 0o600 });
    await rename(tmp, join(dir, name));
    return;
  }
  // JSON.stringify produces one line with no unescaped newlines, so it cannot
  // terminate the quoted here-document early.
  const script = [
    "set -e",
    'if [ -n "$AMA_RUNTIME_DIR" ]; then',
    '  dir="$AMA_RUNTIME_DIR"',
    'elif [ "$(uname -s)" = "Darwin" ]; then',
    '  dir="/tmp/ama-$(id -u)"',
    'elif [ -n "$XDG_RUNTIME_DIR" ]; then',
    '  dir="$XDG_RUNTIME_DIR/ama"',
    "else",
    "  exit 1",
    "fi",
    'mkdir -p -m 700 "$dir"',
    '[ -d "$dir" ] && [ -O "$dir" ]',
    `tmp="$dir/${name}.$$"`,
    `trap 'rm -f "$tmp"' EXIT`,
    "umask 077",
    `cat >"$tmp" <<'AMA_FILE'`,
    line,
    "AMA_FILE",
    `mv -f "$tmp" "$dir/${name}"`,
    "trap - EXIT",
  ].join("\n");
  const out = await runScript(
    `${script}\n`,
    target.ssh,
    undefined,
    `writing ${name} on ${target.label}`,
    10_000,
  );
  if (out === null) {
    throw new Error(`could not write ${name} on ${target.label}`);
  }
}
