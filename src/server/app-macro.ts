// Bundle-time macro helper for the compiled executable (`bun build --compile`).
//
// Phase 0 check 7 (APP.org): Bun refuses `Bun.build()` inside a macro to avoid
// a bundler deadlock, and recommends invoking the CLI with `Bun.spawnSync`.
// `src/server/app-bundle.ts` calls this function with `{ type: "macro" }`, and
// `src/server/app.ts` dynamically imports `app-bundle.ts` only when running
// from a compiled executable (`import.meta.path.startsWith("/$bunfs/")`). That
// way `bun build --compile` embeds the Node ESM bundle once at compile time,
// while running from source skips the macro and never slows startup.

import { fileURLToPath } from "node:url";

/** Absolute path to the app logic's entry module on disk. */
export const APP_LOGIC_ENTRY = fileURLToPath(
  new URL("../app/logic.ts", import.meta.url),
);

/** Repo root, used as cwd so bundle path comments stay short and deterministic. */
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Builds `src/app/logic.ts` into an ES module for Node with `electron` left
 * external, returning the bundled JavaScript source. Intended to be invoked as
 * a Bun macro at compile time (`src/server/app-bundle.ts`).
 */
export function buildAppLogicSync(entry = APP_LOGIC_ENTRY): string {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "build",
      entry,
      "--target=node",
      "--format=esm",
      "--external=electron",
    ],
    {
      cwd: REPO_ROOT,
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
