// The notes folder on the file system (ORG-NOTES.org, "The sync with the file
// system", rules 2 to 5): the walk, the read, the write, and the watch. To
// this module a notes file is a text. It knows no org. The server follows the
// folder through watchFolder, and `ama notes` on each machine reads and writes
// the same folder without a watch.
//
// One idea carries it: a file's stamp, its size and its time, names its text.
// That holds only for a quiet file (QUIET_MS), so the read and the watch wait
// until a file is quiet, and the watch looks again at a folder that is not.
// A write names the text that it replaces, and that text decides, not the
// stamp.
//
// A notes file is a plain org file under the folder, outside every dot folder.
// The walk passes by everything else: Syncthing's .stfolder and .stversions,
// which holds old versions of the notes, Emacs's files beside an edited one
// (.#a.org, #a.org#, a.org~), and the temporary files of a write.
//
// A link counts as what it points to, by the name that it has in the folder:
// a link to an org file is a notes file, and a link to a folder is a
// subfolder. The walk follows it, a write replaces its target and leaves the
// link a link, and the watch also follows the folders behind the links, which
// the folder's own watch does not see. A link to nothing is nothing.

import { type FSWatcher, watch } from "node:fs";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { errorMessage } from "../shared/errors.ts";

/**
 * How far from now the time of a file or a folder must lie for it to be
 * quiet, in ms. Only what a walk finds quiet holds for good:
 *
 * - A later write gets a later time. The kernels' clocks for file times step
 *   by up to 10 ms, so a write right after a stat of a fresh file can leave
 *   the time as it was, and with the same size the stamp.
 * - Emacs writes a file in place, in pieces microseconds apart. A file whose
 *   last piece is this old is whole.
 * - The watch reaches a new folder a moment after the folder appeared: on
 *   Linux, a write there within 1 ms of the first hint gave no hint in 3 to
 *   8 of 25 runs, and from 3 ms on each write gave one. A folder's time
 *   says when its entries last changed.
 *
 * 100 ms is ten of the clocks' steps and thirty times that moment, and short
 * enough that a save in Emacs shows in ama at once.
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
  /**
   * The folders behind the links that lie outside the folder, by their
   * paths: true for a linked folder, whose subfolders count too, and false
   * for the folder of a link's target that is a file or is not there.
   */
  linked: Map<string, boolean>;
}

/** What a walk found different from what the caller knows. */
export interface FolderChange {
  /** The new files and those with another stamp. */
  changed: Map<string, Stamp>;
  /** The files that are no longer there. */
  gone: string[];
  /** All conflict copies in the folder now. */
  conflicts: string[];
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

/** Whether `path` names a notes file of the folder: one that the walk lists. */
export function isNotesFile(path: string): boolean {
  return isOrgFile(path) && !path.includes(CONFLICT);
}

/** The notes file `path` of the folder as a file name. Throws for a path that the walk would not list, so ama reads and writes only what it also follows. */
function fileOf(dir: string, path: string): string {
  if (!isNotesFile(path)) throw new Error(`${path} is no notes file`);
  return join(dir, path);
}

/** null for the error of a file or a folder that is not there, as after a delete between two reads, and of a link that leads in a circle. */
function missing(err: unknown): null {
  const code = (err as { code?: string }).code;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return null;
  throw err;
}

/** A plain file's stamp, also behind a link, or null without a file, and for a folder or a link to nothing of that name. */
async function stampOf(file: string): Promise<Stamp | null> {
  const stats = await stat(file).catch(missing);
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
 * conflict copies, which it leaves out of the files, the folders' times, and
 * the folders behind the links. A folder that does not exist is an empty one.
 */
export async function walkFolder(dir: string): Promise<Walk> {
  const files: [string, Stamp][] = [];
  const conflicts: string[] = [];
  const folders = new Map<string, number>();
  const linked = new Map<string, boolean>();
  const root = await realpath(dir).catch(() => dir);
  /** Takes down a folder behind a link. One in the folder needs no watch of its own. */
  function linkedFolder(folder: string, recursive: boolean): void {
    if (folder === root || folder.startsWith(`${root}/`)) return;
    if (recursive || !linked.has(folder)) linked.set(folder, recursive);
  }
  /**
   * Walks the folder `under`, a path that is empty or ends in a slash.
   * `chain` holds the real paths of the folders from `dir` down to it: a
   * folder that is one of them again, through a link, would never end.
   */
  async function walk(under: string, chain: string[]): Promise<void> {
    // Null for a folder that went away since its own folder's read.
    const stats = await stat(join(dir, under)).catch(missing);
    const entries =
      stats &&
      (await readdir(join(dir, under), { withFileTypes: true }).catch(missing));
    if (!entries) return;
    folders.set(under.slice(0, -1), stats.mtimeMs);
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.name.startsWith(".")) return;
        const path = under + entry.name;
        let folder = entry.isDirectory();
        let file = entry.isFile();
        const here = chain.at(-1) as string;
        let real = join(here, entry.name);
        if (entry.isSymbolicLink()) {
          const link = join(dir, path);
          // Null for a link to nothing, in a circle, or behind a folder
          // that this user may not read.
          const target = await stat(link).catch(() => null);
          const resolved = target && (await realpath(link).catch(() => null));
          if (!resolved) {
            // The target may come, or come back as after a delete and a
            // new file of its name: the watch follows where it would be.
            const to = await readlink(link).catch(() => null);
            if (to !== null) linkedFolder(dirname(resolve(here, to)), false);
            return;
          }
          real = resolved;
          folder = target.isDirectory();
          file = target.isFile() && isOrgFile(path);
          if (folder) linkedFolder(real, true);
          else if (file) linkedFolder(dirname(real), false);
        }
        if (folder) {
          if (!chain.includes(real)) await walk(`${path}/`, [...chain, real]);
        } else if (!file || !isOrgFile(path)) {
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
  await walk("", [root]);
  return {
    files: new Map(files.sort(([a], [b]) => (a < b ? -1 : 1))),
    conflicts: conflicts.sort(),
    folders,
    linked,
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
 * A new file is a hard link to the temporary file instead, which fails when
 * the name exists, so a new file never replaces one. It gets the folders
 * that it needs.
 *
 * Behind a link, the file that the rename replaces is the link's target, so
 * the link stays a link. The temporary file lies beside that target, since a
 * rename stays within one file system.
 */
export async function writeText(
  dir: string,
  path: string,
  text: string,
  replaces: string | null,
): Promise<boolean> {
  const file = fileOf(dir, path);
  return afterWrites(file, async () => {
    const held = await stat(file).catch(missing);
    // Gone, maybe with its folder.
    if (replaces !== null && !held) return false;
    if (replaces === null) await mkdir(dirname(file), { recursive: true });
    const target = held ? await realpath(file).catch(missing) : file;
    // Gone since the stat.
    if (!target) return false;
    // A dot file that does not end in .org, so the walk passes it by.
    const temporary = join(
      dirname(target),
      `.${basename(target)}.${process.pid}.tmp`,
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
        await rename(temporary, target);
        return true;
      }
      try {
        await link(temporary, file);
        return true;
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
        // Another write made the file since the compare. A folder or a link
        // to nothing of that name never reads as a text, so a retry would
        // not end.
        if (await stampOf(file)) return false;
        throw new Error(`${path} exists and is no plain file`);
      }
    } finally {
      await rm(temporary, { force: true });
    }
  });
}

/**
 * Follows the folder (rule 3): `report` gets what each walk found different
 * from the walk before, first every file of the folder. Resolves after that
 * first report, and ends with `signal`.
 *
 * The file watch is only a hint: each of its events starts a walk, whatever
 * it says, and the walk's stamps are the proof. The hints during one walk
 * make one next walk. A new or changed file is reported once it is quiet.
 * While a walk finds a changed file or any folder not quiet, the next walk
 * comes by itself, when the first of them is: the hints can miss what
 * happens in a folder right after it appeared. `report` runs one at a time,
 * and a change whose report failed comes again with the next walk.
 *
 * The watch makes the folder when it is missing, at its start and when it
 * went away, since only a folder that exists can be watched.
 *
 * The folder's own watch sees nothing behind a link. So each walk also
 * starts a watch of every folder behind a link that it found, and ends those
 * of the folders that it no longer found.
 */
export async function watchFolder(
  dir: string,
  signal: AbortSignal,
  report: (change: FolderChange) => void | Promise<void>,
): Promise<void> {
  if (signal.aborted) return;
  /** What the caller knows: the stamps and the conflict copies of the reports so far. */
  const known = new Map<string, Stamp>();
  let conflicts: string[] | null = null;
  let watcher: FSWatcher | undefined;
  /** The inode of the folder that `watcher` watches. */
  let watched: number | undefined;
  /**
   * The watches of the folders behind the links, each by its folder's path,
   * inode, and whether its subfolders count. Null stands for a watch that
   * did not start, so that it is tried and logged once.
   */
  const behind = new Map<string, FSWatcher | null>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hinted = false;
  // From the first walk on, below.
  let walking = true;

  function hint(): void {
    hinted = true;
    if (!walking) void walkOnHints();
  }

  async function walkOnHints(): Promise<void> {
    walking = true;
    while (hinted && !signal.aborted) {
      hinted = false;
      await round().catch((err) =>
        console.error(`the walk of ${dir} failed: ${errorMessage(err)}`),
      );
    }
    walking = false;
  }

  /**
   * Makes the folder if it is missing, and watches the folder that has the
   * name now. Linux's watch follows a folder, not its name, so it sees
   * nothing of a folder that took the place of a removed or a moved one.
   */
  async function follow(): Promise<void> {
    await mkdir(dir, { recursive: true });
    const { ino } = await stat(dir);
    if (ino === watched || signal.aborted) return;
    watcher?.close();
    watcher = watch(dir, { recursive: true }, hint);
    watcher.on("error", (err) =>
      console.error(`the watch of ${dir} failed: ${errorMessage(err)}`),
    );
    watched = ino;
  }

  /**
   * Watches the folders behind the links that a walk found, and no others.
   * What changed in a folder before its watch started gave no hint, so a
   * new watch asks for one more walk. A folder that cannot be watched, as
   * when the system's watches run out, is logged: its files still show, and
   * a change there shows with the next walk.
   */
  async function followLinked(linked: Map<string, boolean>): Promise<void> {
    const wanted = new Map<string, [string, boolean]>();
    for (const [folder, recursive] of linked) {
      // Null also for a folder that this user may not read.
      const stats = await stat(folder).catch(() => null);
      if (stats)
        wanted.set(`${folder}\n${stats.ino}\n${recursive}`, [
          folder,
          recursive,
        ]);
    }
    if (signal.aborted) return;
    for (const [key, old] of behind) {
      if (wanted.has(key)) continue;
      old?.close();
      behind.delete(key);
    }
    for (const [key, [folder, recursive]] of wanted) {
      if (behind.has(key)) continue;
      const failed = (err: unknown) =>
        console.error(`the watch of ${folder} failed: ${errorMessage(err)}`);
      let started: FSWatcher | null = null;
      try {
        started = watch(folder, { recursive }, hint).on("error", failed);
        hinted = true;
      } catch (err) {
        failed(err);
      }
      behind.set(key, started);
    }
  }

  /** One walk, and the report of what it found. */
  async function round(): Promise<void> {
    await follow();
    // Before the walk, so no file counts as older than its stat found it.
    const start = Date.now();
    const walk = await walkFolder(dir);
    await followLinked(walk.linked);
    if (signal.aborted) return;
    const changed = new Map<string, Stamp>();
    /** How long until the first folder or changed file that is not quiet yet is quiet. */
    let wait = Number.POSITIVE_INFINITY;
    for (const mtimeMs of walk.folders.values()) {
      const rest = untilQuiet(mtimeMs, start);
      if (rest > 0) wait = Math.min(wait, rest);
    }
    for (const [path, stamp] of walk.files) {
      if (same(stamp, known.get(path))) continue;
      const rest = untilQuiet(stamp.mtimeMs, start);
      if (rest > 0) wait = Math.min(wait, rest);
      else changed.set(path, stamp);
    }
    clearTimeout(timer);
    if (wait < Number.POSITIVE_INFINITY) timer = setTimeout(hint, wait);
    const gone = [...known.keys()].filter((path) => !walk.files.has(path));
    // Before the first report, `conflicts` is null and differs from every list.
    const listed = walk.conflicts.join("\n") === conflicts?.join("\n");
    if (changed.size === 0 && gone.length === 0 && listed) return;
    await report({ changed, gone, conflicts: walk.conflicts });
    // Only now does the caller know it: a report that failed comes again.
    for (const path of gone) known.delete(path);
    for (const [path, stamp] of changed) known.set(path, stamp);
    conflicts = walk.conflicts;
  }

  const stop = () => {
    clearTimeout(timer);
    watcher?.close();
    for (const linked of behind.values()) linked?.close();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await round();
  } catch (err) {
    stop();
    throw err;
  }
  void walkOnHints();
}
