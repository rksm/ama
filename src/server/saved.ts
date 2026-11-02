// The summaries file: one JSON file in --state-dir with the stored agent
// summaries and workspace lines.

import { mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Saved } from "./state.ts";

export function savedFile(stateDir: string): string {
  return join(stateDir, "summaries.json");
}

/**
 * Reads the file. A missing file means no summaries yet. A file that does
 * not parse is moved aside, so that the next save does not overwrite it.
 */
export async function loadSaved(file: string): Promise<Saved> {
  const empty: Saved = { summaries: {}, lines: {} };
  let text: string;
  try {
    text = await Bun.file(file).text();
  } catch {
    return empty;
  }
  try {
    const saved = JSON.parse(text) as Partial<Saved>;
    if (!isRecord(saved.summaries) || !isRecord(saved.lines)) {
      throw new Error("summaries or lines missing");
    }
    return { summaries: saved.summaries, lines: saved.lines };
  } catch (err) {
    const aside = `${file}.corrupt-${Date.now()}`;
    await rename(file, aside);
    console.error(`${file} is unreadable (${err}); moved it to ${aside}`);
    return empty;
  }
}

/**
 * Returns a function that saves what `read` returns. Writes run one at a
 * time, and calls during a write lead to one more write of the newest data.
 * Each write goes to a temporary file first and then replaces the file, so
 * a crash leaves either the old or the new file, never half of one.
 */
export function saver(file: string, read: () => Saved): () => void {
  let writing = false;
  let dirty = false;
  async function write(): Promise<void> {
    try {
      while (dirty) {
        dirty = false;
        await mkdir(join(file, ".."), { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        const handle = await open(temporary, "w");
        try {
          await handle.writeFile(JSON.stringify(read(), null, 1));
          // On disk before the rename, so that a power loss cannot keep the
          // rename and lose the data.
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, file);
      }
    } catch (err) {
      console.error(`saving ${file} failed: ${err}`);
    } finally {
      writing = false;
    }
  }
  return () => {
    dirty = true;
    if (writing) return;
    writing = true;
    write();
  };
}

function isRecord(value: unknown): value is Record<string, never> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
