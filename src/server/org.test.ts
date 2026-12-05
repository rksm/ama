// The org notes' cache and its read routes, on made-up notes in a folder of
// each test's own. A test waits for the cache's events, never for a time.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_TODO } from "../shared/org.ts";
import type {
  OrgChangeJson,
  OrgFileTextJson,
  OrgNotesJson,
  OrgTreeJson,
} from "../view/org.ts";
import { notesFolder, OrgNotes, orgRoute } from "./org.ts";

// Under load the watch's report can take long, so these tests get more than
// bun's 5 s.
const SLOW = 30_000;

let dir: string;
let org: OrgNotes;
let heard: OrgChangeJson[];
/** How many of `heard` a wait has passed. */
let seen: number;
let wake: () => void;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-org-cache-"));
  heard = [];
  seen = 0;
  wake = () => {};
  org = new OrgNotes((change) => {
    heard.push(change);
    wake();
  });
});
afterEach(async () => {
  org.stop();
  await rm(dir, { recursive: true, force: true });
  await rm(`${dir}-other`, { recursive: true, force: true });
});

/** The next event of the cache that passes `check`. */
async function next(
  check: (change: OrgChangeJson) => boolean = () => true,
): Promise<OrgChangeJson> {
  for (;;) {
    while (seen < heard.length) {
      const change = heard[seen++] as OrgChangeJson;
      if (check(change)) return change;
    }
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
  }
}

/** Writes a file of the folder whose last write is long ago, so it is quiet at once. */
function putOld(path: string, text: string | Uint8Array, folder = dir): void {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  const before = Date.now() / 1000 - 3600;
  utimesSync(file, before, before);
}

const SOURCE = "ama:storm:fox-k7m2x#52040.0.mx7l3b2c";

/** A note with a tie to the agent fox on storm. */
const tied = (title: string, text = "", source = SOURCE) =>
  `* TODO ${title}\n:PROPERTIES:\n:ID:       ${title.toLowerCase()}\n:AMA_SOURCE: ${source}\n:AMA_RANGE: 3-9\n:AMA_FROM: reply at 14:12 · fox\n:END:\n${text}`;

const titles = (change: OrgChangeJson) => change.heads.map((h) => h.title);

test(
  "the cache holds the folder's files, and follows each change by hand",
  async () => {
    putOld("inbox.org", `${tied("Speed", "Does it sleep?\n")}* Plain\n`);
    putOld("projects/tide.org", "#+TITLE: Tide\n* DONE Old\n");
    await org.follow(dir, DEFAULT_TODO);
    const first = await next();
    expect(first).toEqual(org.snapshot());
    expect(first).toMatchObject({ files: [], problems: [], full: true });
    expect(first.heads).toEqual([
      {
        index: 0,
        level: 1,
        todo: "TODO",
        done: false,
        title: "Speed",
        tags: [],
        inheritedTags: [],
        id: "speed",
        tie: { source: SOURCE, range: [3, 9], from: "reply at 14:12 · fox" },
        file: "inbox.org",
      },
    ]);

    // A new file: only its heads come.
    putOld("agents/acme/ama.org", tied("Eviction"));
    expect(await next()).toMatchObject({
      files: ["agents/acme/ama.org"],
      problems: [],
    });
    expect(titles(heard.at(-1) as OrgChangeJson)).toEqual(["Eviction"]);

    // A changed file: its heads now.
    putOld("inbox.org", `${tied("Speed")}\n${tied("Clock")}`);
    const changed = await next();
    expect(changed.files).toEqual(["inbox.org"]);
    expect(titles(changed)).toEqual(["Speed", "Clock"]);

    // A file without ties changes, and names no heads.
    putOld("projects/tide.org", "#+TITLE: Tide\n* DONE Older\n");
    expect(await next()).toEqual({
      heads: [],
      files: ["projects/tide.org"],
      problems: [],
    });

    // A file that went.
    rmSync(join(dir, "agents/acme/ama.org"));
    expect(await next()).toEqual({
      heads: [],
      files: ["agents/acme/ama.org"],
      problems: [],
    });
    expect(titles(org.snapshot())).toEqual(["Speed", "Clock"]);
  },
  SLOW,
);

test(
  "a conflict copy and a file that does not read are problems, and hold no notes",
  async () => {
    putOld("inbox.org", tied("Speed"));
    await org.follow(dir, DEFAULT_TODO);
    await next();
    putOld("inbox.sync-conflict-20261205-174012-ABCDEFG.org", tied("Speed"));
    expect(await next((c) => c.problems.length > 0)).toMatchObject({
      heads: [],
      problems: [
        {
          path: "inbox.sync-conflict-20261205-174012-ABCDEFG.org",
          problem: expect.stringContaining("conflict copy"),
        },
      ],
    });
    // A file that turns into no UTF-8 text loses its notes.
    putOld("inbox.org", new Uint8Array([0x2a, 0x20, 0xff, 0xfe, 0x0a]));
    const broken = await next((c) => c.files.includes("inbox.org"));
    expect(broken.heads).toEqual([]);
    expect(broken.problems).toEqual([
      {
        path: "inbox.org",
        problem: "inbox.org is no UTF-8 text",
      },
      {
        path: "inbox.sync-conflict-20261205-174012-ABCDEFG.org",
        problem: expect.stringContaining("conflict copy"),
      },
    ]);
    expect(org.snapshot().heads).toEqual([]);
    expect(org.file("inbox.org")).toEqual({
      status: 409,
      error: "inbox.org: inbox.org is no UTF-8 text",
    });
    // And reads again once it is text.
    putOld("inbox.org", tied("Mended"));
    const mended = await next((c) => c.files.includes("inbox.org"));
    expect(titles(mended)).toEqual(["Mended"]);
    expect(mended.problems.map((p) => p.path)).toEqual([
      "inbox.sync-conflict-20261205-174012-ABCDEFG.org",
    ]);
  },
  SLOW,
);

test(
  "the trash's notes are no tied notes",
  async () => {
    putOld("trash.org", tied("Deleted"));
    putOld("old/trash.org", tied("Kept"));
    await org.follow(dir, DEFAULT_TODO);
    expect(titles(await next())).toEqual(["Kept"]);
  },
  SLOW,
);

test(
  "other TODO words parse the files again, and another folder starts over",
  async () => {
    putOld(
      "inbox.org",
      "* NEXT Speed\n:PROPERTIES:\n:AMA_SOURCE: ama:storm:fox-k7m2x\n:END:\n",
    );
    putOld(
      "own.org",
      "#+TODO: NEXT | DONE\n* NEXT Own\n:PROPERTIES:\n:AMA_SOURCE: ama:storm:fox-k7m2x\n:END:\n",
    );
    await org.follow(dir, DEFAULT_TODO);
    const todos = (change: OrgChangeJson) =>
      change.heads.map((h) => [h.title, h.todo]);
    expect(todos(await next())).toEqual([
      ["NEXT Speed", null],
      ["Own", "NEXT"],
    ]);
    // The same words change nothing.
    await org.follow(dir, { open: ["TODO"], done: ["DONE"] });
    expect(heard.length).toBe(1);

    await org.follow(dir, { open: ["NEXT"], done: ["DONE"] });
    const again = await next();
    expect(again.full).toBe(true);
    expect(todos(again)).toEqual([
      ["Speed", "NEXT"],
      ["Own", "NEXT"],
    ]);

    // A folder beside the first one, which the first watch does not see.
    const other = `${dir}-other`;
    putOld("moved.org", tied("Moved"), other);
    await org.follow(other, DEFAULT_TODO);
    const moved = await next();
    expect(moved.full).toBe(true);
    expect(titles(moved)).toEqual(["Moved"]);
    expect(org.file("inbox.org")).toMatchObject({ status: 404 });
    // The first folder's watch has ended: a change there tells nothing.
    putOld("inbox.org", tied("Late"));
    putOld("moved.org", tied("Moved again"), other);
    expect(titles(await next())).toEqual(["Moved again"]);
  },
  SLOW,
);

test("a folder that cannot be made is the folder's problem", async () => {
  writeFileSync(join(dir, "file"), "");
  await org.follow(join(dir, "file/notes"), DEFAULT_TODO);
  const change = await next();
  expect(change.heads).toEqual([]);
  expect(change.problems).toEqual([
    { path: "", problem: expect.stringContaining("cannot be followed") },
  ]);
});

test("notes-dir names the folder, and null the state folder's notes", () => {
  expect(notesFolder(null, "/state")).toBe("/state/notes");
  expect(notesFolder("/org/ama", "/state")).toBe("/org/ama");
  expect(notesFolder("~/org/ama", "/state")).toBe(
    join(process.env.HOME ?? "", "org/ama"),
  );
});

/** GET /api/org/<what> with the query, as its JSON. */
async function get<T>(what: string, query = ""): Promise<[number, T]> {
  const res = orgRoute(
    new Request(`http://127.0.0.1/api/org/${what}?${query}`),
    what,
    org,
  );
  return [res.status, (await res.json()) as T];
}

test(
  "the tree lists the files with their counts, and with a filter the headings that match",
  async () => {
    putOld(
      "inbox.org",
      `#+FILETAGS: :inbox:\n${tied("Speed", "Does it SLEEP through the gaps?\n")}* DONE Clock :replay:\n** Gaps\nsleeps\n`,
    );
    putOld("projects/tide.org", "#+TITLE: Tide\n* Plain\n* TODO Later\n");
    putOld("tide.sync-conflict-20261205-174012-ABCDEFG.org", "* Copy\n");
    await org.follow(dir, DEFAULT_TODO);
    await next();

    expect(await get("tree")).toEqual([
      200,
      {
        files: [
          { path: "inbox.org", title: null, notes: 3, ties: 1 },
          { path: "projects/tide.org", title: "Tide", notes: 2, ties: 0 },
        ],
        problems: [
          {
            path: "tide.sync-conflict-20261205-174012-ABCDEFG.org",
            problem: expect.stringContaining("conflict copy"),
          },
        ],
      },
    ]);

    const found = async (query: string) => {
      const [status, tree] = await get<OrgTreeJson>("tree", query);
      expect(status).toBe(200);
      return tree.files.map((f) => [
        f.path,
        f.matches?.map((h) => h.title).join(", "),
      ]);
    };
    // The title or the heading's own text, in any case.
    expect(await found("search=sleep")).toEqual([["inbox.org", "Speed, Gaps"]]);
    expect(await found("search=clo")).toEqual([["inbox.org", "Clock"]]);
    // No match in the drawer or in a child's text.
    expect(await found("search=fox")).toEqual([]);
    expect(await found("search=(a.b")).toEqual([]);
    expect(await found("state=open")).toEqual([
      ["inbox.org", "Speed"],
      ["projects/tide.org", "Later"],
    ]);
    expect(await found("state=done")).toEqual([["inbox.org", "Clock"]]);
    // A tag of its own, of its parent, or of the file.
    expect(await found("tag=replay")).toEqual([["inbox.org", "Clock, Gaps"]]);
    expect(await found("tag=inbox&tag=replay&search=gaps")).toEqual([
      ["inbox.org", "Gaps"],
    ]);
    expect(await found("tag=inbox&state=open")).toEqual([
      ["inbox.org", "Speed"],
    ]);

    const [status, tree] = await get<OrgTreeJson>("tree", "search=gaps");
    expect(status).toBe(200);
    expect(tree.files[0]?.matches?.[1]).toEqual({
      index: 2,
      level: 2,
      todo: null,
      done: false,
      title: "Gaps",
      tags: [],
      inheritedTags: ["inbox", "replay"],
      id: null,
      tie: null,
    });
    expect(await get("tree", "state=active")).toEqual([
      400,
      { error: 'state is one of open, done, not "active"' },
    ]);
  },
  SLOW,
);

test(
  "a file's route answers its whole text, and names a file that is not there",
  async () => {
    const text = "#+TITLE: Tide\n* Plain\n";
    putOld("projects/tide.org", text);
    putOld("bad.org", new Uint8Array([0xff]));
    await org.follow(dir, DEFAULT_TODO);
    await next();
    const [status, file] = await get<OrgFileTextJson>(
      "file",
      "path=projects/tide.org",
    );
    expect(status).toBe(200);
    expect(file).toEqual({
      path: "projects/tide.org",
      text,
      rev: Bun.hash(text).toString(36),
    });
    expect(await get("file", "path=gone.org")).toEqual([
      404,
      { error: "there is no notes file gone.org" },
    ]);
    expect(await get("file", "path=bad.org")).toEqual([
      409,
      { error: "bad.org: bad.org is no UTF-8 text" },
    ]);
    expect((await get("file"))[0]).toBe(400);
    const post = orgRoute(
      new Request("http://127.0.0.1/api/org/file", { method: "POST" }),
      "file",
      org,
    );
    expect(post.status).toBe(405);
    expect((await get("other"))[0]).toBe(404);
  },
  SLOW,
);

test(
  "the notes of a conversation hold each note whose tie names it, with its text",
  async () => {
    const text =
      "#+begin_quote\n--speed 1.0\n#+end_quote\nDoes it sleep?\n** Gaps\nmore\n";
    const inbox = `${tied("Speed", text)}* Other\n${tied("Elsewhere", "", "ama:agent-1:fox-k7m2x")}`;
    putOld("inbox.org", inbox);
    putOld("b.org", tied("Whole", "", "ama:storm:fox-k7m2x"));
    putOld("trash.org", tied("Deleted"));
    await org.follow(dir, DEFAULT_TODO);
    await next();
    const [status, json] = await get<OrgNotesJson>(
      "notes",
      "agent=storm:fox-k7m2x",
    );
    expect(status).toBe(200);
    const byFile = json.notes.sort((a, b) => (a.file < b.file ? -1 : 1));
    expect(byFile.map((n) => [n.file, n.title, n.text])).toEqual([
      ["b.org", "Whole", ""],
      ["inbox.org", "Speed", text],
    ]);
    expect(byFile[1]).toMatchObject({
      index: 0,
      id: "speed",
      tie: { source: SOURCE, range: [3, 9] },
      rev: Bun.hash(inbox).toString(36),
    });
    expect(
      (await get<OrgNotesJson>("notes", "agent=storm:owl-k7m2x"))[1],
    ).toEqual({ notes: [] });
    for (const bad of [
      "",
      "agent=fox-k7m2x",
      "agent=storm:Fox",
      "agent=storm:fox-k7m2x%231.0.abc",
    ])
      expect((await get("notes", bad))[0]).toBe(400);
  },
  SLOW,
);
