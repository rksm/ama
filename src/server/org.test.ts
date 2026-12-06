// The org notes' cache and its read routes, on made-up notes in a folder of
// each test's own. A test waits for the cache's events, never for a time.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { textVersion } from "../notes/changes.ts";
import { DEFAULT_TODO } from "../shared/org.ts";
import {
  MATCH_CAP,
  type OrgChangeAnswer,
  type OrgChangeJson,
  type OrgFileTextJson,
  type OrgNotesJson,
  type OrgTreeJson,
} from "../view/org.ts";
import type { Locate } from "./actions.ts";
import { notesFolder, OrgNotes, openNotesFile, orgRoute } from "./org.ts";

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

/** A note with a tie to the agent fox on storm, and the CREATED date `created` when given. */
const tied = (title: string, text = "", source = SOURCE, created = "") =>
  `* TODO ${title}\n:PROPERTIES:\n:ID:       ${title.toLowerCase()}\n${created && `:CREATED:  ${created}\n`}:AMA_SOURCE: ${source}\n:AMA_RANGE: 3-9\n:AMA_FROM: reply at 14:12 · fox\n:END:\n${text}`;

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
        start: 0,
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
      error: "inbox.org is no UTF-8 text",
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
    // inbox.org reads empty until its first note.
    expect(org.file("inbox.org")).toMatchObject({ text: "" });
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

/** The agents that the routes know: fox on storm, and closed or open makes no difference here. */
const locate: Locate = (id, machine) =>
  id === "fox-k7m2x" && (machine === undefined || machine === "storm")
    ? {
        target: { id: "local", label: "storm", ssh: null },
        address: "/agents/storm/fox-k7m2x",
        name: "fox",
        workspace: "alpha",
      }
    : undefined;

/** GET /api/org/<what> with the query, as its JSON. */
async function get<T>(what: string, query = ""): Promise<[number, T]> {
  const res = await orgRoute(
    new Request(`http://127.0.0.1/api/org/${what}?${query}`),
    what,
    org,
    locate,
  );
  return [res.status, (await res.json()) as T];
}

/** POST /api/org/<what> with the body, as its JSON. */
async function post<T = OrgChangeAnswer>(
  what: string,
  body: unknown,
): Promise<[number, T]> {
  const res = await orgRoute(
    new Request(`http://127.0.0.1/api/org/${what}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    what,
    org,
    locate,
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
        tags: ["inbox", "replay"],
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
      start: expect.any(Number),
      level: 2,
      todo: null,
      done: false,
      title: "Gaps",
      tags: [],
      inheritedTags: ["inbox", "replay"],
      id: null,
      tie: null,
    });
    expect(tree.matched).toBe(2);
    expect(tree.files[0]?.version).toEqual(expect.any(String));
    // With headings: every file with all its headings, for a move's palette.
    const [, every] = await get<OrgTreeJson>("tree", "headings");
    expect(every.matched).toBeUndefined();
    expect(
      every.files.map((f) => [f.path, f.matches?.map((h) => h.title)]),
    ).toEqual([
      ["inbox.org", ["Speed", "Clock", "Gaps"]],
      ["projects/tide.org", ["Plain", "Later"]],
    ]);
    expect(await get("tree", "state=active")).toEqual([
      400,
      { error: 'state is one of open, done, not "active"' },
    ]);
  },
  SLOW,
);

test(
  "a filter answers at most MATCH_CAP headings, in the paths' order, and counts all that match (O16)",
  async () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `* Step ${i}\n`).join("");
    putOld("a.org", many(MATCH_CAP - 2));
    putOld("b.org", many(5));
    putOld("c.org", many(1));
    await org.follow(dir, DEFAULT_TODO);
    await next();
    const [, tree] = await get<OrgTreeJson>("tree", "search=step");
    expect(tree.matched).toBe(MATCH_CAP + 4);
    expect(tree.files.map((f) => [f.path, f.matches?.length])).toEqual([
      ["a.org", MATCH_CAP - 2],
      ["b.org", 2],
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
      version: textVersion(text),
    });
    expect(await get("file", "path=gone.org")).toEqual([
      404,
      { error: "there is no notes file gone.org" },
    ]);
    expect(await get("file", "path=bad.org")).toEqual([
      409,
      { error: "bad.org is no UTF-8 text" },
    ]);
    expect((await get("file"))[0]).toBe(400);
    const put = await orgRoute(
      new Request("http://127.0.0.1/api/org/file", { method: "PUT" }),
      "file",
      org,
      locate,
    );
    expect(put.status).toBe(405);
    expect((await post("tree", {}))[0]).toBe(405);
    expect((await get("other"))[0]).toBe(404);
  },
  SLOW,
);

test(
  "a note's ID names its file, which a link opens, and an ID in two files names both",
  async () => {
    const text = tied("Speed");
    putOld("projects/fox.org", text);
    putOld("a.org", tied("Twice"));
    putOld("b.org", tied("Twice"));
    await org.follow(dir, DEFAULT_TODO);
    await next();
    expect(await get("file", "id=speed")).toEqual([
      200,
      { path: "projects/fox.org", text, version: textVersion(text) },
    ]);
    expect(await get("file", "id=gone")).toEqual([
      404,
      { error: "no note has the ID gone" },
    ]);
    expect(await get("file", "id=twice")).toEqual([
      409,
      {
        error:
          "the ID twice is in a.org and b.org: delete one of the notes, or give it another ID",
      },
    ]);
  },
  SLOW,
);

test(
  "the action id writes an ID into a heading without one, and answers it",
  async () => {
    putOld("journal.org", "* Replay\nIt sleeps.\n");
    await org.follow(dir, DEFAULT_TODO);
    await next();
    const now = read("journal.org");
    const heading = { at: 0, version: textVersion(now) };
    const [status, json] = await post("note", {
      file: "journal.org",
      heading,
      action: "id",
    });
    expect([status, json]).toEqual([
      200,
      {
        kind: "done",
        id: expect.stringMatching(/^replay-[a-z0-9]+$/),
        files: written("journal.org"),
      },
    ]);
    expect(read("journal.org")).toStartWith(
      `* Replay\n:PROPERTIES:\n:ID:       ${(json as { id: string }).id}\n:END:\n`,
    );
  },
  SLOW,
);

test(
  "the open route opens a notes file with the file-opener, at a line for a command",
  async () => {
    putOld("projects/fox.org", "* Fox\n");
    await org.follow(dir, DEFAULT_TODO);
    await next();
    const log = `${dir}-opened`;
    const open = async (fileOpener: string, body: unknown) => {
      const res = await openNotesFile(
        new Request("http://127.0.0.1/api/org/open", {
          method: "POST",
          body: JSON.stringify(body),
        }),
        org,
        fileOpener,
        ["sh", "-c", 'printf "%s\\n" "$1" >>"$0"', log],
      );
      return [res.status, await res.json()];
    };
    const full = join(dir, "projects/fox.org");
    // A command gets +LINE and the path.
    const command = `printf '%s\\n' >>${log}`;
    expect(await open(command, { path: "projects/fox.org", line: 12 })).toEqual(
      [200, { file: full }],
    );
    // The desktop's opener gets the path alone.
    expect(
      await open("desktop", { path: "projects/fox.org", line: 3 }),
    ).toEqual([200, { file: full }]);
    expect(readFileSync(log, "utf8")).toBe(`+12\n${full}\n${full}\n`);
    rmSync(log);
    expect((await open("desktop", { path: "../fox.org" }))[0]).toBe(400);
    expect((await open("desktop", { path: "fox.org", line: 0 }))[0]).toBe(400);
    expect(await open("desktop", { path: "gone.org" })).toEqual([
      404,
      { error: "there is no notes file gone.org" },
    ]);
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
    // The title on the first line and the text under it, as a card edits it.
    expect(byFile.map((n) => [n.file, n.title, n.text])).toEqual([
      ["b.org", "Whole", "Whole"],
      ["inbox.org", "Speed", `Speed\n${text.replace(/\n$/, "")}`],
    ]);
    expect(byFile[1]).toMatchObject({
      start: 0,
      id: "speed",
      tie: { source: SOURCE, range: [3, 9] },
      version: textVersion(inbox),
    });
    expect(
      (await get<OrgNotesJson>("notes", "agent=storm:owl-k7m2x"))[1],
    ).toEqual({ notes: [], defaultFile: "inbox.org" });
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

test(
  "the default file holds the conversation's note with the newest CREATED, by its date and clock",
  async () => {
    putOld("a.org", tied("Morning", "", SOURCE, "[2026-12-05 Sat 09:00]"));
    // As text, "Sa " sorts before "Sat", as Emacs in German writes it.
    putOld("b.org", tied("Afternoon", "", SOURCE, "[2026-12-05 Sa 14:20]"));
    putOld("c.org", tied("Undated"));
    const later = "[2027-01-01 Fri 00:00]";
    putOld("d.org", tied("Elsewhere", "", "ama:agent-1:fox-k7m2x", later));
    putOld("trash.org", tied("Deleted", "", SOURCE, later));
    // Notes on owl: one without CREATED, and one with a date and no clock.
    const owl = "ama:storm:owl-k7m2x";
    putOld("e.org", tied("Owl", "", owl));
    putOld("f.org", tied("Day", "", owl, "[2026-12-06 Sun]"));
    await org.follow(dir, DEFAULT_TODO);
    await next();
    expect(org.defaultFile("storm:fox-k7m2x")).toBe("b.org");
    expect(org.defaultFile("storm:owl-k7m2x")).toBe("f.org");
    rmSync(join(dir, "f.org"));
    await next((change) => change.files.includes("f.org"));
    // A note without CREATED still names its file.
    expect(org.defaultFile("storm:owl-k7m2x")).toBe("e.org");
    expect(org.defaultFile("storm:eel-k7m2x")).toBe("inbox.org");
  },
  SLOW,
);

const read = (path: string) => readFileSync(join(dir, path), "utf8");

/** The answer's files as the folder holds them now, with their versions. */
const written = (...paths: string[]) =>
  paths.map((path) => ({
    path,
    text: read(path),
    version: textVersion(read(path)),
  }));

test(
  "a new note gets its tie with the agent's names, and goes into its conversation's default file",
  async () => {
    putOld("bad.org", new Uint8Array([0xff]));
    await org.follow(dir, DEFAULT_TODO);
    await next();
    const tie = {
      source: "ama:fox-k7m2x#52040.0.mx7l3b2c",
      range: [3, 9],
      what: "reply at 14:12",
    };
    // The conversation's first note goes into inbox.org, which ama makes.
    const [status, made] = await post("notes", {
      title: "How does it pick its speed?",
      text: "Does it sleep?",
      todo: "TODO",
      labels: ["read-path"],
      tie,
    });
    expect(status).toBe(200);
    expect(made).toEqual({
      kind: "done",
      id: expect.stringMatching(/^how-does-it-pick-its-speed-[a-z0-9]+$/),
      files: written("inbox.org"),
    });
    const id = (made as { id: string }).id;
    // Made now (D51).
    const created = /^:CREATED: {2}(.*)$/m.exec(read("inbox.org"))?.[1];
    expect(created).toMatch(/^\[\d{4}-\d\d-\d\d [A-Z][a-z]{2} \d\d:\d\d\]$/);
    expect(read("inbox.org")).toBe(
      [
        `* TODO How does it pick its speed?${" ".repeat(32)}:read_path:`,
        ":PROPERTIES:",
        `:ID:       ${id}`,
        `:CREATED:  ${created}`,
        ":AMA_SOURCE: ama:storm:fox-k7m2x#52040.0.mx7l3b2c",
        ":AMA_RANGE: 3-9",
        ":AMA_FROM: reply at 14:12 · fox",
        ":END:",
        "Does it sleep?",
        "",
      ].join("\n"),
    );
    // The cache takes the write in with the watch's report (rule 1).
    expect(titles(await next())).toEqual(["How does it pick its speed?"]);

    // A file with a newer note on the conversation is the default file now.
    putOld(
      "projects/fox.org",
      tied("Whole", "", "ama:storm:fox-k7m2x", "[2099-01-01 Thu 00:00]"),
    );
    const defaultFile = async () =>
      (await get<OrgNotesJson>("notes", "agent=storm:fox-k7m2x"))[1]
        .defaultFile;
    while ((await defaultFile()) !== "projects/fox.org") await next();
    const [, second] = await post("notes", { title: "Later", tie });
    expect(second.files.map((f) => f.path)).toEqual(["projects/fox.org"]);

    // A file that the request names, under a heading, and a note without a tie.
    const [, under] = await post("notes", {
      title: "Plain",
      to: { file: "projects/fox.org", under: { id: "whole" } },
    });
    expect(read("projects/fox.org")).toContain("** Plain");
    expect(under.kind).toBe("done");
    const [, untied] = await post("notes", { title: "Loose" });
    expect(untied.files.map((f) => f.path)).toEqual(["inbox.org"]);

    // The checks, and nothing written for any of them.
    const files = () => [read("inbox.org"), read("projects/fox.org")];
    const kept = files();
    expect(
      await post<unknown>("notes", {
        title: "x",
        tie: { ...tie, source: "ama:storm:owl-k7m2x" },
      }),
    ).toEqual([400, { error: "no agent storm:owl-k7m2x on any machine" }]);
    expect(
      await post<unknown>("notes", { title: "x", tie: { source: "x" } }),
    ).toEqual([
      400,
      {
        error: expect.stringContaining("tie.source is an agent link"),
      },
    ]);
    expect((await post("notes", { text: "no title" }))[0]).toBe(400);
    expect((await post("notes", { title: "x", labels: ["Bad"] }))[0]).toBe(400);
    for (const file of [
      "../x.org",
      ".hidden/x.org",
      "x.md",
      "inbox.sync-conflict-20261205-174012-ABCDEFG.org",
    ])
      expect(
        (await post("notes", { title: "x", to: { file, under: null } }))[0],
      ).toBe(400);
    expect(
      await post<unknown>("notes", {
        title: "x",
        to: { file: "bad.org", under: null },
      }),
    ).toEqual([409, { error: "bad.org is no UTF-8 text" }]);
    expect(
      await post("notes", { title: "x", to: { file: "new.org", under: null } }),
    ).toEqual([
      400,
      {
        kind: "refused",
        error:
          "new.org is not there: ama makes only inbox.org and trash.org, so make the file first",
        files: [],
      },
    ]);
    expect(
      await post("notes", { title: "TODO", to: { file: "inbox.org" } }),
    ).toEqual([400, expect.objectContaining({ kind: "refused" })]);
    expect(files()).toEqual(kept);
  },
  SLOW,
);

test(
  "a note's changes: done, open, tags, a card's edit, a move, and a delete, with each kind of answer",
  async () => {
    const journal =
      "* TODO Eviction\n:PROPERTIES:\n:ID:       eviction-k3p9x\n:END:\nEvict on the read path.\n* Replay\nIt sleeps.\n";
    putOld("journal.org", journal);
    putOld("other.org", "* Inbox\n");
    await org.follow(dir, DEFAULT_TODO);
    await next();
    const eviction = { file: "journal.org", heading: { id: "eviction-k3p9x" } };

    expect(await post("note", { ...eviction, action: "done" })).toEqual([
      200,
      { kind: "done", files: written("journal.org") },
    ]);
    expect(read("journal.org")).toMatch(
      /^\* DONE Eviction\nCLOSED: \[\d{4}-\d\d-\d\d [A-Z][a-z]{2} \d\d:\d\d\]\n/,
    );
    await post("note", { ...eviction, action: "open" });
    expect(read("journal.org")).toBe(journal);
    await post("note", {
      ...eviction,
      action: "tags",
      add: ["read-path", "cache"],
      remove: [],
    });
    expect(read("journal.org")).toContain(":read_path:cache:\n");
    await post("note", {
      ...eviction,
      action: "tags",
      add: [],
      remove: ["read-path"],
    });
    expect(read("journal.org")).toContain(" :cache:\n");
    // Org tags go on and come off as written, in either case.
    await post("note", {
      ...eviction,
      action: "tags",
      add: ["URGENT", "Later"],
      remove: [],
    });
    expect(read("journal.org")).toContain(" :cache:URGENT:Later:\n");
    await post("note", {
      ...eviction,
      action: "tags",
      add: [],
      remove: ["URGENT", "cache"],
    });
    expect(read("journal.org")).toContain(" :Later:\n");

    // A card's edit of a heading without an ID: by its place in the text
    // that the page read, and that text's version.
    const now = read("journal.org");
    const replay = {
      file: "journal.org",
      heading: { at: now.indexOf("* Replay"), version: textVersion(now) },
    };
    const [status, edited] = await post("note", {
      ...replay,
      action: "edit",
      start: "Replay\nIt sleeps.",
      edited: "Replay\nIt sleeps through the gaps.",
    });
    expect([status, edited]).toEqual([
      200,
      { kind: "done", files: written("journal.org") },
    ]);
    expect(read("journal.org")).toEndWith(
      "* Replay\nIt sleeps through the gaps.\n",
    );
    // The same place in a text that changed since: the page reads again.
    expect(await post("note", { ...replay, action: "done" })).toEqual([
      409,
      {
        kind: "changed",
        error: "the file changed since it was read",
        files: [],
      },
    ]);
    // An edit of lines that the file changed too: nothing is written.
    const kept = read("journal.org");
    expect(
      await post("note", {
        file: "journal.org",
        heading: { id: "eviction-k3p9x" },
        action: "edit",
        start: "Eviction\nEvict on the write path.",
        edited: "Eviction\nEvict on the write path, within 2 percent.",
      }),
    ).toEqual([
      409,
      {
        kind: "overlap",
        error: expect.stringContaining("the same lines"),
        text: expect.stringContaining("<<<<<<< yours"),
        base: "Eviction\nEvict on the read path.",
        files: [],
      },
    ]);
    // An edit that org refuses.
    expect(
      await post("note", {
        ...eviction,
        action: "edit",
        start: "Eviction\nEvict on the read path.",
        edited: "Eviction\n* Not a note's text",
      }),
    ).toEqual([400, expect.objectContaining({ kind: "refused" })]);
    expect(read("journal.org")).toBe(kept);

    // A move into another file, and a delete into the trash: two files each.
    const [, moved] = await post("note", {
      ...eviction,
      action: "move",
      to: { file: "other.org", under: null },
    });
    expect(moved).toEqual({
      kind: "done",
      files: written("other.org", "journal.org"),
    });
    expect(read("other.org")).toContain("* TODO Eviction");
    const [, deleted] = await post("note", {
      file: "other.org",
      heading: { id: "eviction-k3p9x" },
      action: "delete",
    });
    expect(deleted.files.map((f) => f.path)).toEqual([
      "trash.org",
      "other.org",
    ]);
    expect(read("trash.org")).toContain(":AMA_DELETED_FROM: other.org [");
    expect(
      await post("note", { ...eviction, file: "other.org", action: "done" }),
    ).toEqual([
      409,
      {
        kind: "changed",
        error: "no heading has the ID eviction-k3p9x",
        files: [],
      },
    ]);

    // The checks.
    for (const body of [
      { ...eviction, action: "dance" },
      { file: "journal.org", action: "done" },
      {
        file: "journal.org",
        heading: { at: -1, version: "x" },
        action: "done",
      },
      { heading: { id: "x" }, action: "done" },
      { ...eviction, action: "edit", start: "x" },
      { ...eviction, action: "move", to: { file: "" } },
      { ...eviction, action: "tags", add: ["no tag"] },
      { ...eviction, action: "tags", remove: ["a:b"] },
      { ...eviction, action: "tags", add: [3] },
      { ...eviction, file: "x.txt", action: "done" },
      { ...eviction, action: "move", to: { file: "../x.org", under: null } },
    ])
      expect([body, (await post("note", body))[0]]).toEqual([body, 400]);
  },
  SLOW,
);

test(
  "the accept of a whole file merges, or answers the overlap",
  async () => {
    const text = "#+TITLE: Tide\n* One\nfirst\n* Two\nsecond\n";
    putOld("tide.org", text);
    await org.follow(dir, DEFAULT_TODO);
    await next();
    // The file changed in another place since the edit started: both stay.
    putOld("tide.org", text.replace("second", "second, by hand"));
    const [status, done] = await post("file", {
      path: "tide.org",
      start: text,
      edited: text.replace("first", "first, edited"),
    });
    expect([status, done]).toEqual([
      200,
      { kind: "done", files: written("tide.org") },
    ]);
    expect(read("tide.org")).toBe(
      "#+TITLE: Tide\n* One\nfirst, edited\n* Two\nsecond, by hand\n",
    );
    const now = read("tide.org");
    const [overlap, json] = await post("file", {
      path: "tide.org",
      start: text,
      edited: text.replace("second", "second, edited"),
    });
    expect(overlap).toBe(409);
    expect(json).toMatchObject({ kind: "overlap", base: now, files: [] });
    expect(read("tide.org")).toBe(now);
    expect((await post("file", { path: "tide.org", start: text }))[0]).toBe(
      400,
    );
    expect(
      (await post("file", { path: "gone.org", start: "x", edited: "y" }))[1],
    ).toEqual({ kind: "changed", error: "gone.org is not there", files: [] });
  },
  SLOW,
);
