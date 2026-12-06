import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TODO } from "../shared/org.ts";
import { notesCommand } from "./command.ts";
import { NOTES_FILE, notesJson } from "./machine.ts";
import { projectPath } from "./project.ts";

let dir: string;
/** The notes folder, the runtime folder, and the agent's folder, which is no repo. */
let notes: string;
let runtime: string;
let cwd: string;
const env = () => ({
  AMA_RUNTIME_DIR: runtime,
  AMA_AGENT: "quiet-otter-k7m2x",
});

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ama-notes-command-")));
  notes = join(dir, "notes");
  runtime = join(dir, "runtime");
  cwd = join(dir, "work");
  for (const folder of [notes, runtime, cwd]) mkdirSync(folder);
  writeFileSync(
    join(runtime, NOTES_FILE),
    notesJson(notes, "storm", DEFAULT_TODO),
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `ama notes ARGS`, with what it printed. */
async function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => {
    out.push(String(line));
  });
  const error = spyOn(console, "error").mockImplementation((line) => {
    err.push(String(line));
  });
  try {
    const code = await notesCommand(args, env(), cwd);
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const file = (path: string) => readFileSync(join(notes, path), "utf8");

test("without notes.json or without the folder, it fails, says why, and makes no folder (O8)", async () => {
  rmSync(notes, { recursive: true });
  expect(await run("list")).toMatchObject({
    code: 1,
    err: expect.stringContaining("is not on this machine"),
  });
  expect(existsSync(notes)).toBe(false);
  rmSync(join(runtime, NOTES_FILE));
  expect(await run("list")).toMatchObject({
    code: 1,
    err: expect.stringContaining("no dashboard named the notes folder"),
  });
});

test("an agent's first note makes its project's file, ties the note to its conversation, and reads back", async () => {
  const project = projectPath(cwd);
  expect((await run("list")).out).toContain(
    `its first note goes into ${project}`,
  );
  const added = await run(
    "add",
    "--title",
    "Relay plan",
    "--here",
    "--tag",
    "relay-plan",
    "--body",
    "- [ ] read the clock",
  );
  expect(added.code).toBe(0);
  const id = /Made note (\S+) in /.exec(added.out)?.[1] as string;
  expect(added.out).toBe(
    `Made note ${id} in ${project}: [Relay plan](ama:note:${id})`,
  );
  const text = file(project);
  expect(text).toStartWith(`#+ama_project: ${cwd}\n* Relay plan`);
  expect(text).toContain(":relay_plan:");
  expect(text).toContain(`:ID:       ${id}\n`);
  expect(text).toContain(":AMA_SOURCE: ama:storm:quiet-otter-k7m2x\n");
  expect(text).toContain(":AMA_FROM: quiet-otter-k7m2x\n");
  expect(text).toEndWith(":END:\n- [ ] read the clock\n");

  for (const args of [["list"], ["list", "--here"], ["list", "--all"]])
    expect((await run(...args)).out).toBe(
      `${project}:\n- ${id} · Relay plan :relay_plan:`,
    );
  expect((await run("list", "--agent", "storm:other-agent")).out).toBe(
    "No notes.",
  );
  const shown = await run("show", `ama:note:${id}`);
  expect(shown.out).toStartWith(
    `File: ${project}\nLink: [Relay plan](ama:note:${id})\n\n* Relay plan`,
  );
  expect((await run("show", `id:${id}`)).out).toBe(shown.out);
});

test("append, tag, done, reopen, and delete change the note in its file", async () => {
  writeFileSync(
    join(notes, "inbox.org"),
    "* Shared\n:PROPERTIES:\n:ID:       shared\n:END:\nFirst.\n** Child\nUnder it.\n* By Robert\n",
  );
  expect(await run("append", "shared", "--text", "Second.")).toMatchObject({
    code: 0,
  });
  expect(file("inbox.org")).toContain("First.\n\nSecond.\n** Child\n");
  expect((await run("tag", "shared", "add", "relay")).code).toBe(0);
  expect((await run("done", "shared")).code).toBe(0);
  expect(file("inbox.org")).toStartWith("* DONE Shared");
  expect(file("inbox.org")).toContain(":relay:");
  expect((await run("reopen", "shared")).code).toBe(0);
  expect(file("inbox.org")).toStartWith("* TODO Shared");
  // A heading without an ID by its file and line, as list names it.
  expect((await run("list", "--file", "inbox.org")).out).toContain(
    "- inbox.org:10 · By Robert",
  );
  expect((await run("done", "inbox.org:10")).code).toBe(0);
  expect(file("inbox.org")).toContain("* DONE By Robert\nCLOSED: [");
  expect((await run("delete", "shared")).code).toBe(0);
  expect(file("inbox.org")).toStartWith("* DONE By Robert");
  expect(file("trash.org")).toContain(":AMA_DELETED_FROM: inbox.org [");
  expect(await run("show", "shared")).toMatchObject({
    code: 0,
    out: expect.stringContaining("File: trash.org"),
  });
  expect(await run("show", "gone")).toMatchObject({
    code: 1,
    err: "ama notes: no note has the ID gone",
  });
});

test("a project with several files needs --file, and the error lists them", async () => {
  for (const name of ["a.org", "b.org"])
    writeFileSync(join(notes, name), `#+ama_project: ${cwd}\n`);
  expect(await run("add", "--title", "Plan")).toMatchObject({
    code: 2,
    err: `ama notes: the project ${cwd} has 2 notes files: name one with --file: a.org, b.org`,
  });
  expect((await run("add", "--title", "Plan", "--file", "b.org")).code).toBe(0);
  expect(file("b.org")).toContain("* Plan\n");
  expect(await run("add", "--title", "Plan", "--file", "c.org")).toMatchObject({
    code: 1,
    err: expect.stringContaining("c.org is not there"),
  });
  expect(await run("list", "--title", "x")).toMatchObject({
    code: 2,
    err: "ama notes: notes list takes no --title",
  });
});
