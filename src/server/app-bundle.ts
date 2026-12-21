// Compile-time embedded bundle of `src/app/logic.ts`.
//
// Imported dynamically by `src/server/app.ts` only when running inside a
// compiled executable (`/$bunfs/`). `bun build --compile` follows the static
// import path, evaluates the macro once at build time, and embeds the string.
// Running from source never imports this file, so the macro does not run there.

import { buildAppLogicSync } from "./app-macro.ts" with { type: "macro" };

export const BUNDLED_LOGIC: string = buildAppLogicSync();
