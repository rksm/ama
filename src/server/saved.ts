// The JSON files in --state-dir: how they load and save, and the summaries
// file with the stored agent summaries and workspace lines. closed.ts keeps
// the list of closed agents in a file of its own.

import { mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { STATUSES } from "../ai/summary.ts";
import { isPins } from "../view/pins.ts";
import { labelError } from "../view/view.ts";
import type { SavedCleanup } from "./cleanup.ts";
import type {
  Clippy,
  ManualStatus,
  Saved,
  Silence,
  StoredLine,
  StoredSummary,
} from "./state.ts";

export function savedFile(stateDir: string): string {
  return join(stateDir, "summaries.json");
}

export function loadSaved(file: string): Promise<Saved> {
  const empty: Saved = {
    summaries: {},
    lines: {},
    manualStatuses: {},
    silences: {},
    labels: {},
    removedLabels: {},
    pins: {},
  };
  return loadJson(file, empty, (data) => {
    const saved = data as Partial<Saved> | null;
    if (!isRecord(saved?.summaries) || !isRecord(saved.lines)) {
      throw new Error("summaries or lines missing");
    }
    return {
      summaries: keep(saved.summaries, isStoredSummary),
      lines: keep(saved.lines, isStoredLine),
      // Files from before manual statuses have none.
      manualStatuses: isRecord(saved.manualStatuses)
        ? keep(saved.manualStatuses, isManualStatus)
        : {},
      // Files from before silences have none.
      silences: isRecord(saved.silences) ? keep(saved.silences, isSilence) : {},
      // Files from before labels have none.
      labels: isRecord(saved.labels) ? keep(saved.labels, isLabels) : {},
      removedLabels: isRecord(saved.removedLabels)
        ? keep(saved.removedLabels, isLabels)
        : {},
      // Files from before pins have none.
      pins: isRecord(saved.pins) ? keep(saved.pins, isPins) : {},
      // Files from before these have none.
      ...(typeof saved.autoSummaries === "boolean" && {
        autoSummaries: saved.autoSummaries,
      }),
      ...(typeof saved.staleDaysOverride === "number" &&
        Number.isFinite(saved.staleDaysOverride) &&
        saved.staleDaysOverride > 0 && {
          staleDaysOverride: saved.staleDaysOverride,
        }),
      ...(Array.isArray(saved.cleanups) && {
        cleanups: saved.cleanups.filter(isSavedCleanup),
      }),
      ...(isClippy(saved.clippy) && { clippy: saved.clippy }),
    };
  });
}

/**
 * Reads a JSON file with `read`, which throws when the data has the wrong
 * shape and drops entries of the wrong shape, as a hand edit can leave. A
 * missing file gives `empty`. Any other read error stops the server, since
 * the next save would replace a file that may still hold data. A file that
 * does not parse, or that `read` rejects, is moved aside for the same reason.
 */
export async function loadJson<T>(
  file: string,
  empty: T,
  read: (data: unknown) => T,
): Promise<T> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return empty;
    throw err;
  }
  try {
    return read(JSON.parse(text));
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
export function saver(file: string, read: () => unknown) {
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

export function isStoredSummary(value: unknown): value is StoredSummary {
  const v = value as StoredSummary | null;
  return (
    isTime(v?.ranAt) &&
    typeof v.summary?.work === "string" &&
    typeof v.summary.next === "string" &&
    STATUSES.includes(v.summary.status) &&
    Array.isArray(v.summary.links) &&
    // Summaries from before files have none.
    (v.summary.files === undefined || Array.isArray(v.summary.files)) &&
    // Summaries from before labels have none.
    (v.summary.labels === undefined ||
      (Array.isArray(v.summary.labels) &&
        v.summary.labels.every((l) => labelError(l) === null)))
  );
}

export function isManualStatus(value: unknown): value is ManualStatus {
  return STATUSES.includes(value as ManualStatus);
}

/**
 * A time in ms since the epoch: a whole number that a Date can hold. Others
 * break toISOString() or a cursor of the closed list.
 */
export function isTime(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    !Number.isNaN(new Date(value as number).getTime())
  );
}

function isSilence(value: unknown): value is Silence {
  const v = value as Silence | null;
  return isTime(v?.at) && Number.isInteger(v.stateChangeSeq);
}

function isClippy(value: unknown): value is Clippy {
  const v = value as Clippy | null;
  return typeof v?.target === "string" && typeof v.agent === "string";
}

function isLabels(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((l) => labelError(l) === null)
  );
}

function isSavedCleanup(value: unknown): value is SavedCleanup {
  const v = value as SavedCleanup | null;
  return (
    typeof v?.target === "string" &&
    typeof v.pane === "string" &&
    typeof v.key === "string" &&
    (v.request === null || typeof v.request === "string") &&
    Number.isInteger(v.turns) &&
    (v.session === null || typeof v.session === "string") &&
    typeof v.check === "boolean"
  );
}

function isStoredLine(value: unknown): value is StoredLine {
  const v = value as StoredLine | null;
  return isTime(v?.ranAt) && typeof v.line === "string";
}

function isRecord(value: unknown): value is Record<string, never> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
