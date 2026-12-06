// `ama notes` (ORG-NOTES.org, "Agents"): an agent reads and writes Robert's
// notes as the headings of the org files in the notes folder of its own
// machine (D38), with the changes of changes.ts, and asks no dashboard. The
// dashboard shows each change through its watch of the folder.
//
// A note is named by its ID, by its link (ama:note:ID or id:ID), or, for a
// heading without an ID, by its file and line (FILE:LINE). An agent's new
// note goes into its project's file (project.ts, D14).

import { parseArgs } from "node:util";
import type { Env } from "../runner/paths.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type Heading,
  type Org,
  type Tie,
  tagError,
  tagOf,
} from "../shared/org.ts";
import { noteText } from "../shared/org-edit.ts";
import { markdownLink, noteLink, noteOfLink } from "../view/agent-links.ts";
import { type Name, orgMatcher, readOrgFilters, tiedTo } from "../view/org.ts";
import {
  addNote,
  deleteNote,
  editNote,
  markDone,
  markOpen,
  type Result,
  TRASH,
  tagNote,
  textVersion,
} from "./changes.ts";
import { isNotesFile, writeText } from "./files.ts";
import { type MachineNotes, machineNotes, readNotes } from "./machine.ts";
import { projectFiles, projectKey, projectPath } from "./project.ts";

export const NOTES_USAGE = `Usage:
  ama notes list [--here | --agent MACHINE:ID] [--file PATH | --all]
                 [--search TEXT] [--state open|done] [--tag TAG,...]
  ama notes show NOTE
  ama notes add --title TITLE [--body TEXT | --body-file FILE|-]
                [--file PATH] [--tag TAG,...] [--here]
  ama notes append NOTE (--text TEXT | --text-file FILE|-)
  ama notes tag NOTE add|remove TAG...
  ama notes done|reopen|delete NOTE...

Reads and writes Robert's notes: the headings of the org files in the notes
folder of this machine, whose path a dashboard writes into the runtime
folder when it connects. It asks no dashboard. NOTE is a note's ID, its
link (ama:note:ID or id:ID), or FILE:LINE for a heading without an ID. A
note's text is org.

list prints the headings of the project's files, of the file PATH, or of
every file (--all), each with its NOTE. --here and --agent print the notes
tied to a conversation, from every file. The project is the one of the
current folder: its repo's remote, else its main repo, else the folder.
show prints a note with its subtree. add writes a heading at the end of the
project's file, or of the file PATH. A project with no file gets
agents/<project>/ama.org, and one with several needs --file. --here ties the
note to the agent that runs the command ($AMA_AGENT). append adds a
paragraph to the note's own text, done and reopen set its TODO word, and
delete moves it to trash.org. ama skill notes says more.`;

/** A failure to report, with the exit code. */
class Failure extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

/** The flags of each command. */
const FLAGS: Record<string, string[]> = {
  list: ["here", "agent", "file", "all", "search", "state", "tag"],
  show: [],
  add: ["title", "body", "body-file", "file", "tag", "here"],
  append: ["text", "text-file"],
  tag: [],
  done: [],
  reopen: [],
  delete: [],
};

/** The flags whose value is text that may start with "-", as a list does. */
const TEXT_FLAGS = ["--title", "--body", "--text", "--search"];

const text = { type: "string" } as const;
const OPTIONS = {
  here: { type: "boolean" },
  agent: text,
  file: text,
  all: { type: "boolean" },
  search: text,
  state: text,
  tag: text,
  title: text,
  body: text,
  "body-file": text,
  text: text,
  "text-file": text,
  help: { type: "boolean" },
} as const;

/** Runs `ama notes` in the folder `cwd`, and returns its exit code. */
export async function notesCommand(
  args: string[],
  env: Env,
  cwd = process.cwd(),
): Promise<number> {
  try {
    // parseArgs takes a value that starts with "-" for a flag unless it
    // comes as --body=VALUE.
    const joined: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] as string;
      const next = args[i + 1];
      if (TEXT_FLAGS.includes(arg) && next !== undefined) {
        joined.push(`${arg}=${next}`);
        i++;
      } else joined.push(arg);
    }
    let parsed: ReturnType<
      typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
    >;
    try {
      parsed = parseArgs({
        args: joined,
        allowPositionals: true,
        options: OPTIONS,
      });
    } catch (err) {
      throw new Failure(errorMessage(err), 2);
    }
    const { values, positionals } = parsed;
    if (values.help) {
      console.log(NOTES_USAGE);
      return 0;
    }
    const [action = "list", ...names] = positionals;
    if (!Object.hasOwn(FLAGS, action))
      throw new Failure(
        `notes takes ${Object.keys(FLAGS).join(", ")}, not "${action}"`,
        2,
      );
    const flags = FLAGS[action] as string[];
    const other = Object.keys(values).find((key) => !flags.includes(key));
    if (other) throw new Failure(`notes ${action} takes no --${other}`, 2);
    const folder = await machineNotes(env);
    if (typeof folder === "string") throw new Failure(folder);
    const run = { folder, values, names, env, cwd };
    if (action === "list") await list(run);
    else if (action === "show") await show(run);
    else if (action === "add") await add(run);
    else if (action === "append") await append(run);
    else if (action === "tag") await tag(run);
    else await mark(run, action);
    return 0;
  } catch (err) {
    if (!(err instanceof Failure)) throw err;
    console.error(`ama notes: ${err.message}`);
    return err.exitCode;
  }
}

/** One run of a command. */
interface Run {
  folder: MachineNotes;
  values: ReturnType<
    typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
  >["values"];
  names: string[];
  env: Env;
  cwd: string;
}

/** Every notes file, parsed. A file that does not read gets a line on stderr. */
const read = (folder: MachineNotes) =>
  readNotes(folder, (path, why) =>
    console.error(`ama notes: ${path} holds no notes: ${why}`),
  );

/** The conversation of the agent that runs the command, as "<machine>:<agent ID>". */
function here({ folder, env }: Run): string {
  if (!env.AMA_AGENT)
    throw new Failure(
      "--here needs $AMA_AGENT, which only an agent that ama runs has",
      2,
    );
  return `${folder.machine}:${env.AMA_AGENT}`;
}

/** The tags of --tag, as org writes them. */
function tagsOf(given: string[]): string[] {
  const tags = given.filter(Boolean).map(tagOf);
  const bad = tags.map(tagError).find(Boolean);
  if (bad) throw new Failure(bad, 2);
  return tags;
}

/** Text from a flag, or from the file of its other flag, or from stdin for "-". */
async function textOf(
  given: string | undefined,
  file: string | undefined,
  flags: string,
): Promise<string | undefined> {
  if (given !== undefined && file !== undefined)
    throw new Failure(`give ${flags}, not both`, 2);
  if (file === undefined) return given;
  try {
    return file === "-" ? await Bun.stdin.text() : await Bun.file(file).text();
  } catch (err) {
    throw new Failure(`${file} does not read: ${errorMessage(err)}`);
  }
}

/** The number of each heading's line, from 1. */
function headingLines(org: Org): number[] {
  let line = 1;
  let at = 0;
  return org.headings.map((heading) => {
    for (; at < heading.start; at++) if (org.text.charCodeAt(at) === 10) line++;
    return line;
  });
}

/** How a list names a note: its ID, or its file and line. */
const refOf = (path: string, heading: Heading, line: number): string =>
  heading.id ?? `${path}:${line}`;

/** A heading's line in a list: its NOTE, its TODO word, its title, and its own tags. */
function listLine(path: string, heading: Heading, line: number): string {
  const todo = heading.todo ? `${heading.todo} ` : "";
  const tags = heading.tags.length ? ` :${heading.tags.join(":")}:` : "";
  return `${"  ".repeat(heading.level - 1)}- ${refOf(path, heading, line)} · ${todo}${heading.title}${tags}`;
}

async function list(run: Run): Promise<void> {
  const { values, names } = run;
  if (names.length) throw new Failure(`unexpected "${names[0]}"`, 2);
  if (values.here && values.agent !== undefined)
    throw new Failure("give --here or --agent, not both", 2);
  if (values.file !== undefined && values.all)
    throw new Failure("give --file or --all, not both", 2);
  const query = new URLSearchParams();
  if (values.search !== undefined) query.set("search", values.search);
  if (values.state !== undefined) query.set("state", values.state);
  for (const tag of tagsOf((values.tag ?? "").split(",")))
    query.append("tag", tag);
  const { filters, errors } = readOrgFilters(query);
  if (errors.length) throw new Failure(errors.join("; "), 2);
  const matches = orgMatcher(filters);
  const agent = values.here ? here(run) : values.agent;
  const notes = await read(run.folder);
  let paths: string[];
  if (values.file !== undefined) {
    if (!notes.has(values.file))
      throw new Failure(`there is no notes file ${values.file}`);
    paths = [values.file];
  } else if (values.all || agent !== undefined) {
    // The trash's notes show beside no conversation (D31).
    paths = [...notes.keys()].filter(
      (path) => agent === undefined || path !== TRASH,
    );
  } else {
    const key = await projectKey(run.cwd);
    paths = projectFiles(notes, key);
    if (!paths.length) {
      console.log(
        `The project ${key} has no notes file yet: its first note goes into ${projectPath(key)}.`,
      );
      return;
    }
  }
  const lines: string[] = [];
  for (const path of paths) {
    const org = notes.get(path) as Org;
    const numbers = headingLines(org);
    const shown = org.headings.flatMap((heading, i) =>
      matches(heading, org.text) &&
      (agent === undefined || (heading.tie && tiedTo(heading.tie, agent)))
        ? [listLine(path, heading, numbers[i] as number)]
        : [],
    );
    if (shown.length) lines.push(`${path}:`, ...shown);
  }
  console.log(lines.length ? lines.join("\n") : "No notes.");
}

/** A note that a command names, with its file. */
interface Found {
  path: string;
  org: Org;
  heading: Heading;
  /** How a change names it. */
  name: Name;
}

/** The note that `given` names: an ID, a note link, or FILE:LINE. */
function find(notes: Map<string, Org>, given: string): Found {
  const id =
    noteOfLink(given) ?? (given.startsWith("id:") ? given.slice(3) : null);
  const at = id ? null : /^(.+\.org):(\d+)$/.exec(given);
  if (at) {
    const [, path = "", line] = at;
    const org = notes.get(path);
    if (!org) throw new Failure(`there is no notes file ${path}`);
    const numbers = headingLines(org);
    const heading = org.headings.find((_, i) => numbers[i] === Number(line));
    if (!heading)
      throw new Failure(`no heading starts at line ${line} of ${path}`);
    return {
      path,
      org,
      heading,
      // A heading without an ID by its place in the text that was read.
      name: heading.id
        ? { id: heading.id }
        : { at: heading.start, version: textVersion(org.text) },
    };
  }
  const wanted = id ?? given;
  const found = [...notes].flatMap(([path, org]) =>
    org.headings
      .filter((heading) => heading.id === wanted)
      .map((heading) => ({ path, org, heading })),
  );
  const [first] = found;
  if (!first) throw new Failure(`no note has the ID ${wanted}`);
  const paths = [...new Set(found.map((f) => f.path))];
  if (paths.length > 1)
    throw new Failure(
      `the ID ${wanted} is in ${paths.join(" and ")}: Robert removes one of the notes`,
    );
  return { ...first, name: { id: wanted } };
}

/** The one NOTE of a command. */
function one({ names }: Run, action: string): string {
  const [name, extra] = names;
  if (name === undefined || extra !== undefined)
    throw new Failure(`notes ${action} takes one NOTE`, 2);
  return name;
}

/** Ends with a Failure unless the change is done. */
function check(result: Result): void {
  if (result.kind === "done") return;
  throw new Failure(
    result.kind === "overlap"
      ? "the note changed in the same lines meanwhile: show it again, and run the command again"
      : result.message,
  );
}

async function show(run: Run): Promise<void> {
  const { path, org, heading } = find(await read(run.folder), one(run, "show"));
  console.log(
    [
      `File: ${path}`,
      ...(heading.id
        ? [`Link: ${markdownLink(heading.title, noteLink(heading.id))}`]
        : []),
      "",
      org.text.slice(heading.start, heading.end).trimEnd(),
    ].join("\n"),
  );
}

async function add(run: Run): Promise<void> {
  const { values, names, folder } = run;
  if (names.length) throw new Failure(`unexpected "${names[0]}"`, 2);
  const title = values.title?.trim();
  if (!title || title.includes("\n"))
    throw new Failure("notes add takes --title with one line of text", 2);
  const body = await textOf(
    values.body,
    values["body-file"],
    "--body or --body-file",
  );
  const tags = tagsOf((values.tag ?? "").split(","));
  let tie: Tie | null = null;
  // AMA_FROM names the agent by its ID: its name is the dashboard's.
  if (values.here)
    tie = {
      source: `ama:${here(run)}`,
      range: null,
      from: run.env.AMA_AGENT ?? null,
    };
  let file = values.file;
  if (file === undefined) {
    const key = await projectKey(run.cwd);
    const files = projectFiles(await read(folder), key);
    if (files.length > 1)
      throw new Failure(
        `the project ${key} has ${files.length} notes files: name one with --file: ${files.join(", ")}`,
        2,
      );
    file = files[0];
    if (file === undefined) {
      // The project's first note (D13). A file of that name that is there
      // already, without the line, stays as it is.
      file = projectPath(key);
      await writeText(folder.dir, file, `#+ama_project: ${key}\n`, null);
    }
  } else if (!isNotesFile(file))
    throw new Failure(
      `${file} is no notes file: a path under the notes folder that ends in .org, outside the folders that start with a dot`,
      2,
    );
  const result = await addNote(
    folder,
    { file, under: null },
    { title, text: body, tags, tie },
    new Date(),
  );
  check(result);
  const id = result.kind === "done" ? (result.id as string) : "";
  console.log(
    `Made note ${id} in ${file}: ${markdownLink(title, noteLink(id))}`,
  );
}

async function append(run: Run): Promise<void> {
  const given = one(run, "append");
  const added = (
    await textOf(
      run.values.text,
      run.values["text-file"],
      "--text or --text-file",
    )
  )?.trim();
  if (!added) throw new Failure("notes append takes --text or --text-file", 2);
  const { path, org, heading, name } = find(await read(run.folder), given);
  // The paragraph goes at the end of the note's own text, before its
  // children, in the form of noteText: the title, then the text.
  const now = noteText(org, heading);
  const ownEnd = heading.title.length + 1 + heading.textEnd - heading.textStart;
  const own = now.slice(0, ownEnd).trimEnd();
  // The lines between the text and the first child stay as they are.
  const gap = now.slice(own.length, ownEnd) || "\n";
  const children = now.slice(ownEnd);
  const edited = `${own}${own.includes("\n") ? "\n\n" : "\n"}${added}${children ? gap + children : ""}`;
  check(await editNote(run.folder, path, name, { start: now, edited }));
  console.log(`Appended to note ${given}.`);
}

async function tag(run: Run): Promise<void> {
  const [given, verb, ...tags] = run.names;
  if (!given || (verb !== "add" && verb !== "remove") || !tags.length)
    throw new Failure("notes tag takes NOTE, add or remove, and TAG...", 2);
  const { path, name } = find(await read(run.folder), given);
  const change = { add: [] as string[], remove: [] as string[] };
  change[verb] = tagsOf(tags);
  const result = await tagNote(run.folder, path, name, change);
  check(result);
  console.log(`${verb === "add" ? "Tagged" : "Untagged"} note ${given}.`);
}

const DID: Record<string, string> = {
  done: "Done",
  reopen: "Reopened",
  delete: "Deleted",
};

/** done, reopen, or delete, for each NOTE in turn, each from a new read, since one changes the file of the next. */
async function mark(run: Run, action: string): Promise<void> {
  if (!run.names.length) throw new Failure(`notes ${action} takes a NOTE`, 2);
  for (const given of run.names) {
    const { path, name } = find(await read(run.folder), given);
    const now = new Date();
    check(
      action === "done"
        ? await markDone(run.folder, path, name, now)
        : action === "reopen"
          ? await markOpen(run.folder, path, name)
          : await deleteNote(run.folder, path, name, now),
    );
    console.log(`${DID[action]}: note ${given}.`);
  }
}
