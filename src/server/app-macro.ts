// Bundle-time macro helper and shared build arguments for `src/app/logic.ts`.
//
// Checked on 2026-12-01 (BRIEF.org, "Phase 0's results"): Bun refuses
// `Bun.build()` inside a macro to avoid a bundler deadlock, and recommends
// invoking the CLI with `Bun.spawnSync`.
// `src/server/app-bundle.ts` calls `buildAppLogicSync()` with `{ type: "macro" }`,
// and `src/server/app.ts` dynamically imports `app-bundle.ts` only when running
// from a compiled executable (`import.meta.path.startsWith("/$bunfs/")`). That
// way `bun build --compile` embeds the Node ESM bundle once at compile time,
// while running from source skips the macro and never slows startup.

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path to the app logic's entry module on disk. */
export const APP_LOGIC_ENTRY = fileURLToPath(
  new URL("../app/logic.ts", import.meta.url),
);

/** Repo root, used as cwd so bundle path comments stay short and independent of process.cwd(). */
export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Shared `bun build` CLI arguments for `src/app/logic.ts`, used by the server,
 * the compile-time macro, and the live apply gate so all three build the exact
 * same Node ES module with `electron` left external.
 */
export function appLogicBuildArgs(
  entry = APP_LOGIC_ENTRY,
  outfile?: string,
): string[] {
  const args = [
    "build",
    entry,
    "--target=node",
    "--format=esm",
    "--external=electron",
  ];
  if (outfile) args.push("--outfile", outfile);
  return args;
}

/**
 * Working directory for `bun build` so emitted source-path comments never
 * depend on `process.cwd()`.
 * lessismore: Bun resolves symlinks before writing path comments, so the hash
 * also names `node_modules`'s real path once the logic imports an npm package
 * (snapshots link `node_modules` into `code/modules/<lock hash>/`). Revisit
 * when `src/app/logic.ts` imports an npm package.
 */
export function appLogicBuildCwd(entry: string): string {
  return entry === APP_LOGIC_ENTRY ? REPO_ROOT : dirname(entry);
}

/**
 * Builds `src/app/logic.ts` into an ES module for Node with `electron` left
 * external, returning the bundled JavaScript source. Intended to be invoked as
 * a Bun macro at compile time (`src/server/app-bundle.ts`).
 */
export function buildAppLogicSync(entry = APP_LOGIC_ENTRY): string {
  const result = Bun.spawnSync(
    [process.execPath, ...appLogicBuildArgs(entry)],
    {
      cwd: appLogicBuildCwd(entry),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim();
    throw new Error(`could not build ${entry}${stderr ? `: ${stderr}` : ""}`);
  }
  return result.stdout.toString();
}
