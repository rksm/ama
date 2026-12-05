// The notes folder on the file system (ORG-NOTES.org, "The sync with the file
// system", rules 2 to 5): the walk, the read, and the write. To this module
// a notes file is a text. It knows no org. The server and `ama notes` on each
// machine read and write the same folder through it.
//
// One idea carries it: a file's stamp, its size and its time, names its text.
// That holds only for a quiet file (QUIET_MS), so the read waits until a file
// is quiet. A write names the text that it replaces, and that text decides,
// not the stamp.
//
// A notes file is a plain org file under the folder, outside every dot folder.
// The walk passes by everything else: Syncthing's .stfolder and .stversions,
// which holds old versions of the notes, Emacs's files beside an edited one
// (.#a.org, #a.org#, a.org~), the temporary files of a write, and every link,
// since the watch sees no change behind one.

import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * How far from now a file's time must lie for the file to be quiet, in ms.
 * Only a quiet file's stamp names its text for good:
 *
 * - A later write gets a later time. The kernels' clocks for file times step
 *   by up to 10 ms, so a write right after a stat of a fresh file can leave
 *   the time as it was, and with the same size the stamp.
 * - Emacs writes a file in place, in pieces microseconds apart. A file whose
 *   last piece is this old is whole.
 *
 * 100 ms is ten such steps, and short enough that a save in Emacs shows in
 * ama at once.
 */
export const QUIET_MS = 100;

/** What the walk compares of a file (rule 3): its size in bytes and the time of its last write. */
export interface Stamp {
  size: number;
  mtimeMs: number;
}

/** The folder as one walk found it. */
export interface Walk {
  /** Each notes file's stamp, by the file's path under the folder, in the paths' order. */
  files: Map<string, Stamp>;
  /** Syncthing's conflict copies of notes files, which are no notes files (F14), in the paths' order. */
  conflicts: string[];
  /** The time when each walked folder's entries last changed, by the folder's path: "" is the folder itself. */
  folders: Map<string, number>;
}

/** The mark of Syncthing's conflict copy in a file's name (F14). */
const CONFLICT = ".sync-conflict-";

/** Whether the walk looks at the file `path`: an org file outside every dot folder. */
function isOrgFile(path: string): boolean {
  return (
    path.endsWith(".org") &&
    path.split("/").every((name) => name !== "" && !name.startsWith("."))
  );
}

/** The notes file `path` of the folder as a file name. Throws for a path that the walk would not list, so ama reads and writes only what it also follows. */
function fileOf(dir: string, path: string): string {
  if (!isOrgFile(path) || path.includes(CONFLICT))
    throw new Error(`${path} is no notes file`);
  return join(dir, path);
}

/** null for the error of a file or a folder that is not there, as after a delete between two reads. */
function missing(err: unknown): null {
  const code = (err as { code?: string }).code;
  if (code === "ENOENT" || code === "ENOTDIR") return null;
  throw err;
}

/** A plain file's stamp, or null without a file, and for a link or a folder of that name. */
async function stampOf(file: string): Promise<Stamp | null> {
  const stats = await lstat(file).catch(missing);
  return stats?.isFile() ? { size: stats.size, mtimeMs: stats.mtimeMs } : null;
}

function same(a: Stamp, b: Stamp | null | undefined): boolean {
  return a.size === b?.size && a.mtimeMs === b.mtimeMs;
}

/**
 * How long until a file or a folder with this time is quiet, in ms: 0 for a
 * quiet one. A time in the future counts like one in the past: Syncthing set
 * it from another machine's clock, and no write here made it.
 */
function untilQuiet(mtimeMs: number, now: number): number {
  return Math.max(0, QUIET_MS - Math.abs(now - mtimeMs));
}

/**
 * Walks the folder and its subfolders: every notes file with its stamp, the
 * conflict copies, which it leaves out of the files, and the folders' times.
 * A folder that does not exist is an empty one.
 */
export async function walkFolder(dir: string): Promise<Walk> {
  const files: [string, Stamp][] = [];
  const conflicts: string[] = [];
  const folders = new Map<string, number>();
  /** Walks the folder `under`, a path that is empty or ends in a slash. */
  async function walk(under: string): Promise<void> {
    // Null for a folder that went away since its own folder's read.
    const stats = await stat(join(dir, under)).catch(missing);
    const entries =
      stats &&
      (await readdir(join(dir, under), { withFileTypes: true }).catch(missing));
    if (!entries) return;
    folders.set(under.slice(0, -1), stats.mtimeMs);
    await Promise.all(
      entries.map(async (entry) => {
        const path = under + entry.name;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".")) await walk(`${path}/`);
        } else if (!entry.isFile() || !isOrgFile(path)) {
          // No notes file.
        } else if (path.includes(CONFLICT)) {
          conflicts.push(path);
        } else {
          // Null for a file that went away since the folder's read.
          const stamp = await stampOf(join(dir, path));
          if (stamp) files.push([path, stamp]);
        }
      }),
    );
  }
  await walk("");
  return {
    files: new Map(files.sort(([a], [b]) => (a < b ? -1 : 1))),
    conflicts: conflicts.sort(),
    folders,
  };
}

/** Fails on bytes that are no UTF-8, and keeps a byte order mark, so a text names its file's bytes exactly. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Reads the whole text of the notes file `path` (rule 4), with the stamp that
 * names it, or null without such a file. It waits until the file is quiet,
 * and reads again when the stamp changed during the read, so it returns no
 * half of a text that Emacs writes right now.
 */
export async function readText(
  dir: string,
  path: string,
): Promise<{ text: string; stamp: Stamp } | null> {
  const file = fileOf(dir, path);
  for (;;) {
    const stamp = await stampOf(file);
    if (!stamp) return null;
    const wait = untilQuiet(stamp.mtimeMs, Date.now());
    if (wait > 0) {
      await Bun.sleep(wait);
      continue;
    }
    const bytes = await readFile(file).catch(missing);
    if (!bytes || !same(stamp, await stampOf(file))) continue;
    try {
      return { text: utf8.decode(bytes), stamp };
    } catch {
      throw new Error(`${path} is no UTF-8 text`);
    }
  }
}

/** The last write of each file that has one, which never rejects. */
const writes = new Map<string, Promise<void>>();

/** Runs `write` after the writes to `file` that wait or run in this process (rule 5). */
function afterWrites<T>(file: string, write: () => Promise<T>): Promise<T> {
  const result = (writes.get(file) ?? Promise.resolve()).then(write);
  const done = result.then(
    () => {},
    () => {},
  );
  writes.set(file, done);
  void done.then(() => {
    if (writes.get(file) === done) writes.delete(file);
  });
  return result;
}

/**
 * Puts `text` into the notes file `path`, in place of the text `replaces`
 * that the caller read there, or of no file for null (rule 2). Answers false
 * and changes nothing when the file holds another text by now, is gone, or
 * exists against a null: the caller then reads the file again.
 *
 * The text goes to a temporary file beside the file, and a rename puts it in
 * place (rule 5), with the mode of the file that it replaces. The compare
 * comes after the temporary file, so only the rename lies between the two: a
 * gap of microseconds, which the design accepts, also between two processes.
 * A new file is a link to the temporary file instead, which fails when the
 * name exists, so a new file never replaces one. It gets the folders that it
 * needs.
 */
export async function writeText(
  dir: string,
  path: string,
  text: string,
  replaces: string | null,
): Promise<boolean> {
  const file = fileOf(dir, path);
  return afterWrites(file, async () => {
    const held = await lstat(file).catch(missing);
    // Gone, maybe with its folder.
    if (replaces !== null && !held) return false;
    if (replaces === null) await mkdir(dirname(file), { recursive: true });
    // A dot file that does not end in .org, so the walk passes it by.
    const temporary = join(
      dirname(file),
      `.${basename(file)}.${process.pid}.tmp`,
    );
    try {
      const handle = await open(temporary, "w");
      try {
        if (held) await handle.chmod(held.mode & 0o7777);
        await handle.writeFile(text);
        // On disk before the rename, so that a power loss cannot keep the
        // rename and lose the text.
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (((await readText(dir, path))?.text ?? null) !== replaces)
        return false;
      if (replaces !== null) {
        await rename(temporary, file);
        return true;
      }
      try {
        await link(temporary, file);
        return true;
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
        // Another write made the file since the compare. A link or a folder
        // of that name never reads as a text, so a retry would not end.
        if (await stampOf(file)) return false;
        throw new Error(`${path} exists and is no plain file`);
      }
    } finally {
      await rm(temporary, { force: true });
    }
  });
}
