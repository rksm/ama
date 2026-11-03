// Robert's settings in config.yaml. The server reads the file at start and
// again whenever it changes, and the SSE stream takes each change to the
// overview. BRIEF.org's "Config file" section lists the keys.

import { readFileSync, unwatchFile, watchFile } from "node:fs";

export interface Config {
  /** The widest the overview and the closed page get, in pixels. Null uses the full window. */
  maxWidth: number | null;
}

export const DEFAULT_CONFIG: Config = { maxWidth: 1600 };

/** Reads the text of config.yaml. Throws an error that names each problem. */
export function parseConfig(text: string): Config {
  const data: unknown = Bun.YAML.parse(text);
  // An empty file, or one with only comments, sets nothing.
  if (data === null) return DEFAULT_CONFIG;
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error("the file must hold keys, such as max-width: 1600");
  }
  const config = { ...DEFAULT_CONFIG };
  const problems: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (key === "max-width") {
      if (value === "none") config.maxWidth = null;
      else if (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value > 0
      )
        config.maxWidth = value;
      else
        problems.push(
          `max-width must be a whole number of pixels, such as 1600, or none, not ${JSON.stringify(value)}`,
        );
    } else {
      problems.push(`unknown key ${JSON.stringify(key)}`);
    }
  }
  if (problems.length) throw new Error(problems.join("; "));
  return config;
}

/**
 * Calls `apply` with the file's config now and after each change. A missing
 * file means the defaults. A file that cannot be read or fails the checks
 * keeps the last good config, and `apply` gets the error too. Returns a
 * function that stops the watch.
 *
 * It polls the file's stat. Editors save by replacing the file, which a
 * watch on the file itself stops seeing.
 */
export function watchConfig(
  file: string,
  apply: (config: Config, error: string | null) => void,
  intervalMs = 1000,
): () => void {
  let last = DEFAULT_CONFIG;
  const load = () => {
    try {
      last = parseConfig(readFileSync(file, "utf8"));
      apply(last, null);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        last = DEFAULT_CONFIG;
        apply(last, null);
        return;
      }
      const error = `${file}: ${err instanceof Error ? err.message : err}`;
      console.error(error);
      apply(last, error);
    }
  };
  load();
  watchFile(file, { interval: intervalMs }, load);
  return () => unwatchFile(file, load);
}
