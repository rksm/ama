import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Notes, type NotesChange, noteFile, parseNoteFile } from "./notes.ts";

let dir: string;
let changes: NotesChange[];
let notes: Notes;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-notes-"));
  changes = [];
  notes = new Notes(
    () => join(dir, "notes"),
    (change) => changes.push(change),
  );
  await notes.scan();
  changes = [];
});

afterEach(async () => {
  notes.stop();
  await rm(dir, { recursive: true, force: true });
});

const source = {
  link: "ama:storm:fox-k7m2x#1.0.abc",
  agent: "fox",
  workspace: "relay",
  what: "reply at 13:19",
};

test("a file round-trips, with the keys that the note does not know", () => {
  const file =
    "---\ncreated: 2026-12-03T15:37:30Z\nupdated: 2026-12-03T16:00:00Z\ndone: true\nlabels: [b, a, a]\nsources:\n  - link: ama:storm:fox-k7m2x\n    agent: fox\nmine: {keep: 1}\n---\n\n# Title\n\nText\n";
  const parsed = parseNoteFile(file, new Date(0));
  if (typeof parsed === "string") throw new Error(parsed);
  expect(parsed.fields).toEqual({
    body: "# Title\n\nText\n",
    labels: ["a", "b"],
    done: true,
    section: null,
    created: "2026-12-03T15:37:30.000Z",
    updated: "2026-12-03T16:00:00.000Z",
    sources: [
      {
        link: "ama:storm:fox-k7m2x",
        agent: "fox",
        workspace: null,
        what: null,
      },
    ],
  });
  expect(parsed.extra).toEqual({ mine: { keep: 1 } });
  const again = parseNoteFile(
    noteFile(parsed.fields, parsed.extra),
    new Date(0),
  );
  expect(again).toEqual(parsed);
});

test("a source's range of marked text round-trips", () => {
  const fields = {
    body: "Check it.\n",
    labels: [],
    done: false,
    section: null,
    created: "2026-12-03T15:37:30.000Z",
    updated: "2026-12-03T15:37:30.000Z",
    sources: [{ ...source, range: [3, 19] as [number, number] }],
  };
  const parsed = parseNoteFile(noteFile(fields, {}), new Date(0));
  expect(typeof parsed !== "string" && parsed.fields).toEqual(fields);
});

test("a section that Robert named stands in the file, and none leaves no key", () => {
  const fields = {
    body: "# Plan\n",
    labels: [],
    done: false,
    section: "Ideas: next week",
    created: "2026-12-03T15:37:30.000Z",
    updated: "2026-12-03T15:37:30.000Z",
    sources: [],
  };
  const file = noteFile(fields, {});
  expect(file).toContain('section: "Ideas: next week"');
  const parsed = parseNoteFile(file, new Date(0));
  expect(typeof parsed !== "string" && parsed.fields).toEqual(fields);
  expect(noteFile({ ...fields, section: null }, {})).not.toContain("section");
});

test("a file without front matter is a note, and a bad one is none", () => {
  const plain = parseNoteFile("Just text\n", new Date(5));
  expect(typeof plain !== "string" && plain.fields).toMatchObject({
    body: "Just text\n",
    labels: [],
    done: false,
    created: new Date(5).toISOString(),
  });
  expect(parseNoteFile("---\n[a\n---\nx", new Date(0))).toStartWith(
    "its front matter is no YAML",
  );
  expect(parseNoteFile("---\n- a\n---\nx", new Date(0))).toBe(
    "its front matter is no YAML mapping",
  );
  const empty = parseNoteFile("---\n---\nx", new Date(0));
  expect(typeof empty !== "string" && empty.fields.body).toBe("x");
});

test("a known key that the note cannot hold makes the file no note, so no write drops it", () => {
  const front = (yaml: string) =>
    parseNoteFile(`---\n${yaml}\n---\nx`, new Date(0));
  expect(front("labels: relay")).toBe("its labels are no list");
  expect(front("labels: [relay, Urgent]")).toStartWith(
    'its labels: a label holds 1 to 30 lowercase letters, digits, "-", or "_", not "Urgent"',
  );
  expect(front("done: yes")).toBe("its done is neither true nor false");
  expect(front("section: [a]")).toStartWith("its section: a section's name");
  expect(front("sources: ama:storm:fox-k7m2x")).toBe("its sources are no list");
  expect(front("sources:\n  - link: nope")).toStartWith(
    'its source "nope" is no agent link',
  );
  const link = "ama:storm:fox-k7m2x";
  expect(front(`sources:\n  - link: ${link}\n    what: [plan, 2]`)).toBe(
    `its source ${link} holds what: a source holds only link, agent, workspace, what, each as text, and a range`,
  );
  expect(front(`sources:\n  - link: ${link}\n    range: [5, 2]`)).toStartWith(
    `its source ${link}: a source's range is [start, end]`,
  );
  expect(front(`sources:\n  - link: ${link}\n    mine: x`)).toStartWith(
    `its source ${link} holds mine:`,
  );
  expect(typeof front("labels:\ndone:\nsources:")).not.toBe("string");
});

test("a time by hand becomes an ISO time, which sorts as text", () => {
  const parsed = parseNoteFile(
    "---\ncreated: 2026-12-03T10:00:00+02:00\nupdated: nonsense\n---\nx",
    new Date(5),
  );
  expect(typeof parsed !== "string" && parsed.fields).toMatchObject({
    created: "2026-12-03T08:00:00.000Z",
    updated: new Date(5).toISOString(),
  });
});

test("create, edit, append, label, finish, and delete a note", async () => {
  const made = await notes.create({
    body: "# Relay plan\n\nFirst\n",
    labels: ["relay"],
    done: false,
    section: null,
    sources: [source],
  });
  expect(made.id).toMatch(/^relay-plan-[a-z0-9]{5}$/);
  expect(changes).toEqual([{ notes: [made], gone: [], problems: [] }]);
  expect(await readdir(join(dir, "notes"))).toEqual([`${made.id}.md`]);

  const stale = made.rev;
  const edited = await notes.change(made.id, {
    action: "edit",
    rev: made.rev,
    body: "# Relay plan\n\nSecond\n",
  });
  if (!edited || !("note" in edited)) throw new Error("no edit");
  expect(edited.note.rev).not.toBe(stale);
  expect(
    await notes.change(made.id, { action: "edit", rev: stale, body: "x" }),
  ).toEqual({ conflict: edited.note });

  const appended = await notes.change(
    made.id,
    { action: "append", text: "Third", sources: [] },
    [source, { ...source, link: "ama:storm:fox-k7m2x#2.0.abd" }],
  );
  expect(appended && "note" in appended && appended.note).toMatchObject({
    body: "# Relay plan\n\nSecond\n\nThird\n",
    sources: [source, { ...source, link: "ama:storm:fox-k7m2x#2.0.abd" }],
  });

  await notes.change(made.id, {
    action: "labels",
    add: ["b"],
    remove: ["relay"],
  });
  await notes.change(made.id, { action: "done", done: true });
  expect(notes.get(made.id)).toMatchObject({ labels: ["b"], done: true });

  // A change that changes nothing writes nothing.
  const count = changes.length;
  await notes.change(made.id, { action: "done", done: true });
  expect(changes).toHaveLength(count);

  expect(await notes.renameLabel("b", "c")).toBe(1);
  expect(notes.get(made.id)?.labels).toEqual(["c"]);

  expect(await notes.change(made.id, { action: "delete" })).toEqual({
    deleted: true,
  });
  expect(changes.at(-1)).toEqual({ notes: [], gone: [made.id], problems: [] });
  expect(await readdir(join(dir, "notes"))).toEqual([]);
  expect(await notes.change("nope", { action: "done", done: true })).toBeNull();
});

test("a section's rename moves its notes and keeps their time of change", async () => {
  const draft = { labels: [], done: false, sources: [] };
  const a = await notes.create({ ...draft, body: "a\n", section: "Relay" });
  const b = await notes.create({ ...draft, body: "b\n", section: "Other" });
  const c = await notes.create({ ...draft, body: "c\n", section: null });
  expect(await notes.renameSection("Relay", "Ops")).toBe(1);
  expect(notes.get(a.id)).toMatchObject({ section: "Ops", updated: a.updated });
  expect(notes.get(b.id)?.section).toBe("Other");
  expect(notes.get(c.id)?.section).toBeNull();
  expect(await notes.renameSection("Relay", "Ops")).toBe(0);
});

test("a scan reads the edits by hand once, and reports the bad files", async () => {
  const made = await notes.create({
    body: "One\n",
    labels: [],
    done: false,
    section: null,
    sources: [],
  });
  changes = [];
  // A scan after the store's own write reports nothing.
  await notes.scan();
  expect(changes).toEqual([]);

  const path = join(dir, "notes", `${made.id}.md`);
  await writeFile(path, (await readFile(path, "utf8")).replace("One", "Two"));
  await writeFile(join(dir, "notes", "plain.md"), "# Plain\n");
  await writeFile(join(dir, "notes", "x.sync-conflict-20261203-1.md"), "x");
  await writeFile(join(dir, "notes", "bad.md"), "---\n[\n---\n");
  await writeFile(join(dir, "notes", ".hidden.md"), "x");
  await writeFile(join(dir, "notes", "plain.md~"), "x");
  await notes.scan();
  expect(changes).toHaveLength(1);
  const [change] = changes;
  expect(change?.notes.map((n) => [n.id, n.body])).toEqual([
    [made.id, "Two\n"],
    ["plain", "# Plain\n"],
  ]);
  expect(change?.problems).toHaveLength(2);
  expect(change?.problems[0]).toContain("bad.md: its front matter is no YAML");
  expect(change?.problems[1]).toContain("conflict copy of Syncthing");

  changes = [];
  await notes.scan();
  expect(changes).toEqual([]);

  await rm(path);
  await rm(join(dir, "notes", "bad.md"));
  await notes.scan();
  expect(changes).toEqual([
    {
      notes: [],
      gone: [made.id],
      problems: [expect.stringContaining("Syncthing")],
    },
  ]);
});

test("a folder that cannot be read keeps its notes, with a problem, until a read works", async () => {
  const made = await notes.create({
    body: "One\n",
    labels: [],
    done: false,
    section: null,
    sources: [],
  });
  changes = [];
  await chmod(join(dir, "notes"), 0o000);
  try {
    await notes.scan();
  } finally {
    await chmod(join(dir, "notes"), 0o700);
  }
  expect(changes).toEqual([
    { notes: [], gone: [], problems: [expect.stringContaining("EACCES")] },
  ]);
  expect(notes.get(made.id)?.body).toBe("One\n");
  changes = [];
  await notes.scan();
  expect(changes).toEqual([{ notes: [], gone: [], problems: [] }]);
});

test("another folder replaces all notes", async () => {
  await notes.create({
    body: "One\n",
    labels: [],
    done: false,
    sources: [],
    section: null,
  });
  let folder = join(dir, "notes");
  const moved = new Notes(
    () => folder,
    (change) => changes.push(change),
  );
  await moved.scan();
  folder = join(dir, "other");
  changes = [];
  await moved.scan();
  expect(changes).toEqual([{ notes: [], gone: [], problems: [], full: true }]);
});
