// The summaries file: one JSON file in --state-dir with the stored agent
// summaries and workspace lines.

import { mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { STATUSES } from "../ai/summary.ts";
import type {
  ManualStatus,
  Saved,
  StoredLine,
  StoredSummary,
} from "./state.ts";

export function savedFile(stateDir: string): string {
  return join(stateDir, "summaries.json");
}

/**
 * Reads the file. A missing file means no summaries yet. Any other read
 * error stops the server, since the next save would replace a file that may
 * still hold summaries. A file that does not parse is moved aside for the
 * same reason. Entries of the wrong shape, as a hand edit can leave, are
 * dropped.
 */
export async function loadSaved(file: string): Promise<Saved> {
  const empty: Saved = { summaries: {}, lines: {}, manualStatuses: {} };
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return empty;
    throw err;
  }
  try {
    const saved = JSON.parse(text) as Partial<Saved>;
    if (!isRecord(saved.summaries) || !isRecord(saved.lines)) {
      throw new Error("summaries or lines missing");
    }
    return {
      summaries: keep(saved.summaries, isStoredSummary),
      lines: keep(saved.lines, isStoredLine),
      // Files from before manual statuses have none.
      manualStatuses: isRecord(saved.manualStatuses)
        ? keep(saved.manualStatuses, isManualStatus)
        : {},
    };
  } catch (err) {
    const aside = `${file}.corrupt-${Date.now()}`;
    await rename(file, aside);
    console.error(`${file} is unreadable (${err}); moved it to ${aside}`);
    return empty;
  }
}

/**
 * Returns `save`, which saves what `read` returns, and `flushed`, which
 * resolves once no write runs. Writes run one at a time, and calls during a
 * write lead to one more write of the newest data. Each write goes to a
 * temporary file first and then replaces the file, so a crash leaves either
 * the old or the new file, never half of one.
 */
export function saver(file: string, read: () => Saved) {
  let writing = false;
  let dirty = false;
  let running = Promise.resolve();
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
  return {
    save(): void {
      dirty = true;
      if (writing) return;
      writing = true;
      running = write();
    },
    flushed: (): Promise<void> => running,
  };
}

function keep<T>(
  entries: Record<string, unknown>,
  valid: (value: unknown) => value is T,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(entries).filter((entry): entry is [string, T] =>
      valid(entry[1]),
    ),
  );
}

function isStoredSummary(value: unknown): value is StoredSummary {
  const v = value as StoredSummary | null;
  return (
    typeof v?.ranAt === "number" &&
    typeof v.summary?.work === "string" &&
    typeof v.summary.next === "string" &&
    STATUSES.includes(v.summary.status) &&
    Array.isArray(v.summary.links)
  );
}

function isManualStatus(value: unknown): value is ManualStatus {
  return STATUSES.includes(value as ManualStatus);
}

function isStoredLine(value: unknown): value is StoredLine {
  const v = value as StoredLine | null;
  return typeof v?.ranAt === "number" && typeof v.line === "string";
}

function isRecord(value: unknown): value is Record<string, never> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
