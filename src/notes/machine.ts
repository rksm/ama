// The notes folder of this machine as a dashboard named it (ORG-NOTES.org,
// "Agents", D38). The dashboard writes notes.json into each machine's runtime
// folder at each connect, as it writes quota.json. `ama notes` and the list
// of a project's notes at an agent's start read it, and then the files of
// the folder, with no dashboard. The folder has the same path from ~/ on
// every machine, so notes.json names a folder under the home folder from
// "~/".

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { type Env, runtimeDir } from "../runner/paths.ts";
import { errorMessage } from "../shared/errors.ts";
import { type Org, parseOrg, type TodoWords } from "../shared/org.ts";
import type { Folder } from "./changes.ts";
import { readText, walkFolder } from "./files.ts";

/** The file of the runtime folder. */
export const NOTES_FILE = "notes.json";

/** What notes.json holds. */
interface NotesJson {
  /** The notes folder, from "~/" when it is under the home folder. */
  dir: string;
  /** The dashboard's label of the machine, which a tie's agent link names. */
  machine: string;
  /** The TODO words of a file without a #+TODO line (D47). */
  todo: TodoWords;
}

/** The notes folder of this machine, and its label. */
export type MachineNotes = Folder & { machine: string };

/** notes.json's line for the machine `machine`, with the folder `dir` as a path of the dashboard's machine. */
export function notesJson(
  dir: string,
  machine: string,
  todo: TodoWords,
): string {
  const under = relative(homedir(), dir);
  const shown =
    under && !under.startsWith("..") && !isAbsolute(under) ? `~/${under}` : dir;
  return JSON.stringify({ dir: shown, machine, todo } satisfies NotesJson);
}

/**
 * The notes folder of this machine, or why there is none: without
 * notes.json, and when the folder is not on the machine. ama makes no notes
 * folder (O8): Syncthing brings it.
 */
export async function machineNotes(env: Env): Promise<MachineNotes | string> {
  let file: string;
  try {
    file = join(runtimeDir(env), NOTES_FILE);
  } catch (err) {
    return `this machine has no runtime folder: ${errorMessage(err)}`;
  }
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null)
    return `no dashboard named the notes folder to this machine yet: a dashboard writes ${file} when it connects to the machine`;
  let json: NotesJson;
  try {
    json = JSON.parse(text);
    if (
      typeof json.dir !== "string" ||
      typeof json.machine !== "string" ||
      !Array.isArray(json.todo?.open) ||
      !Array.isArray(json.todo?.done)
    )
      throw new Error("it lacks dir, machine, or todo");
  } catch (err) {
    return `${file} does not read: ${errorMessage(err)}`;
  }
  const dir = json.dir.startsWith("~/")
    ? join(homedir(), json.dir.slice(2))
    : json.dir;
  const folder = await stat(dir).catch(() => null);
  if (!folder?.isDirectory())
    return `the notes folder ${json.dir} is not on this machine: ama makes none, and Syncthing brings it`;
  return { dir, todo: json.todo, machine: json.machine };
}

/**
 * Every notes file of the folder, parsed, by its path in the paths' order.
 * A file that does not read holds no notes, and `problem` hears why.
 */
export async function readNotes(
  folder: Folder,
  problem: (path: string, why: string) => void,
): Promise<Map<string, Org>> {
  const paths = [...(await walkFolder(folder.dir)).files.keys()];
  const texts = await Promise.all(
    paths.map((path) =>
      readText(folder.dir, path).catch((err: unknown) => {
        problem(path, errorMessage(err));
        return null;
      }),
    ),
  );
  const notes = new Map<string, Org>();
  paths.forEach((path, i) => {
    const read = texts[i];
    if (read) notes.set(path, parseOrg(read.text, folder.todo));
  });
  return notes;
}
