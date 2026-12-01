// The gate (BRIEF.org, "Decisions"): the checks that a commit passes before an
// apply makes it live. It runs in the worktree that holds the commit, with the
// dev shell's tools: bun, just, tsc, and biome.

import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../runner/paths.ts";
import { git, tryRun } from "./code.ts";

/** The step of the gate that failed, with its output. */
export interface GateFailure {
  step: string;
  output: string;
}

/**
 * Runs the gate in the worktree `dir` on its HEAD, with the unit tests next
 * to the files that changed since `base`. Returns the first step that
 * failed, or null.
 */
export async function gate(
  dir: string,
  base: string,
  env: Env,
): Promise<GateFailure | null> {
  const changed = (await git(dir, ["diff", "--name-only", base, "HEAD"], env))
    .split("\n")
    .filter(Boolean);
  const tests = testsNextTo(changed, (file) => existsSync(join(dir, file)));
  const pages = readdirSync(join(dir, "src", "page"))
    .filter((file) => file.endsWith(".html"))
    .map((file) => join("src", "page", file));
  const out = await mkdtemp(join(tmpdir(), "ama-gate-"));
  // By name, not process.execPath: a compiled ama runs no Bun commands.
  const bun = "bun";
  const steps: [string, string[]][] = [
    ["just check", ["just", "check"]],
    // In production mode, a page that does not build serves an empty body
    // and logs nothing (BRIEF.org, "The source and the snapshots").
    ["the build of the pages", [bun, "build", ...pages, "--outdir", out]],
    // The server builds src/app/logic.ts for Node with electron left external
    // (APP.org, "The backend's side").
    [
      "the build of the app's logic",
      [
        bun,
        "build",
        join("src", "app", "logic.ts"),
        "--target=node",
        "--format=esm",
        "--external=electron",
        "--outfile",
        join(out, "app-logic.mjs"),
      ],
    ],
    // It also fails on a throw at load time, which a build misses (F10).
    ["the load check", [bun, "src/main.ts", "--help"]],
  ];
  if (tests.length > 0) {
    steps.push([
      "the tests next to the changed files",
      [bun, "test", ...tests.map((file) => `./${file}`)],
    ]);
  }
  try {
    for (const [step, command] of steps) {
      const result = await tryRun(command, dir, env);
      if (result.code !== 0) {
        return { step, output: `${result.stdout}${result.stderr}`.trim() };
      }
    }
    return null;
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/**
 * The unit tests next to the changed files: foo.test.ts for foo.ts, and each
 * changed test itself, as far as they exist.
 */
export function testsNextTo(
  changed: string[],
  exists: (file: string) => boolean,
): string[] {
  const tests = changed.map((file) =>
    file.endsWith(".test.ts") ? file : file.replace(/\.ts$/, ".test.ts"),
  );
  return [...new Set(tests)].filter(
    (file) => file.endsWith(".test.ts") && exists(file),
  );
}
