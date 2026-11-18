// Stand-ins for direnv and systemctl, for the tests of the runner. A test
// puts their folder alone on the runner's PATH, so no test runs the real ones.

import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface Tools {
  /** What `direnv status --json` says of the folder's .envrc: allowed 0, 1, or 2, or none. */
  envrc?: { allowed: number; exported?: Record<string, string | null> };
  /** What `systemctl --user is-system-running` prints. Without it, no systemctl. */
  systemState?: string;
}

/** Writes the stand-ins into dir/bin and returns that folder. */
export async function fakeTools(dir: string, tools: Tools): Promise<string> {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  const status = tools.envrc
    ? { allowed: tools.envrc.allowed, path: join(dir, ".envrc") }
    : null;
  await script(
    join(bin, "direnv"),
    `if [ "$1" = status ]; then
  echo '${JSON.stringify({ state: { foundRC: status } })}'
else
  echo 'direnv: loading .envrc' >&2
  echo '${JSON.stringify(tools.envrc?.exported ?? {})}'
fi`,
  );
  if (tools.systemState !== undefined) {
    await script(join(bin, "systemctl"), `echo ${tools.systemState}`);
  }
  return bin;
}

async function script(file: string, body: string): Promise<void> {
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}
