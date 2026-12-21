// Build-time macro that embeds Iosevka (weights 400, 500, 600) from
// src/page/fonts/ as base64 @font-face rules so the local strip view works
// offline and when logic.js is served from the backend without sibling files.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export function iosevkaFontFaces(): string {
  const dir = join(import.meta.dirname, "../page/fonts");
  const weights = [400, 500, 600] as const;
  return weights
    .map((weight) => {
      const data = readFileSync(join(dir, `iosevka-${weight}.woff2`)).toString(
        "base64",
      );
      return `@font-face{font-family:"Iosevka";src:url("data:font/woff2;base64,${data}") format("woff2");font-weight:${weight};font-style:normal;}`;
    })
    .join("\n");
}
