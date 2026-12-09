import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_TODO, parseOrg, type TodoWords } from "../shared/org.ts";
import type { Name } from "../view/org.ts";
import {
  acceptFile,
  addNote,
  deleteNote,
  editNote,
  eraseNote,
  type Folder,
  giveId,
  markDone,
  markOpen,
  moveNote,
  tagNote,
  textVersion,
} from "./changes.ts";

let dir: string;
let folder: Folder;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-notes-changes-"));
  folder = { dir, todo: DEFAULT_TODO };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes a file whose last write is long ago, so that a read takes it at once. */
function putOld(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
  const before = Date.now() / 1000 - 3600;
  utimesSync(join(dir, path), before, before);
}

const text = (path: string) => readFileSync(join(dir, path), "utf8");

/** The name of the heading with the title in the file as it is now, by its place in the text. */
function placeOf(path: string, title: string): Name {
  const org = parseOrg(text(path));
  const heading = org.headings.find((h) => h.title === title);
  if (!heading) throw new Error(`no heading ${title}`);
  return { at: heading.start, version: textVersion(org.text) };
}

/**
 * The file's TODO words, which write `change` into the file the first times
 * that a change parses a text: so the file changes after the change read it,
 * and before it writes, as when another writer comes in between.
 */
function wordsThatWrite(
  path: string,
  times: number,
  change: string,
): TodoWords {
  let left = times;
  return {
    get open() {
      if (left > 0) {
        left--;
        putOld(path, change + text(path));
      }
      return ["TODO"];
    },
    done: ["DONE"],
  };
}

const TIME = new Date(2026, 11, 5, 17, 40);
const CLOSED = "CLOSED: [2026-12-05 Sat 17:40]";

const NOTES = [
  "* TODO Eviction",
  ":PROPERTIES:",
  ":ID:       eviction-k3p9x",
  ":END:",
  "Evict on the read path.",
  "",
  "* Replay",
  "It sleeps.",
  "",
].join("\n");

describe("a new note", () => {
  test("goes to the end of the file, with an ID from its title and its tie", async () => {
    putOld("journal.org", NOTES);
    const result = await addNote(
      folder,
      { file: "journal.org", under: null },
      {
        todo: "TODO",
        title: "How does it pick its speed?",
        tags: ["replay"],
        text: "#+begin_quote\n--speed 1.0 is real time\n#+end_quote\nDoes it sleep?\n",
        tie: {
          source: "ama:storm:cache-eviction-k3p9x#52040.0.mx7l3b2c",
          range: [114, 188],
          from: "reply at 14:12 · cache eviction",
        },
      },
      TIME,
    );
    if (result.kind !== "done") throw new Error(JSON.stringify(result));
    expect(result.id).toMatch(/^how-does-it-pick-its-speed-[a-z2-9]{5}$/);
    const after = [
      NOTES.trimEnd(),
      "",
      "* TODO How does it pick its speed?                                   :replay:",
      ":PROPERTIES:",
      `:ID:       ${result.id}`,
      ":CREATED:  [2026-12-05 Sat 17:40]",
      ":AMA_SOURCE: ama:storm:cache-eviction-k3p9x#52040.0.mx7l3b2c",
      ":AMA_RANGE: 114-188",
      ":AMA_FROM: reply at 14:12 · cache eviction",
      ":END:",
      "#+begin_quote",
      "--speed 1.0 is real time",
      "#+end_quote",
      "Does it sleep?",
      "",
    ].join("\n");
    expect(text("journal.org")).toBe(after);
    expect(result.texts).toEqual({ "journal.org": after });
  });

  test("goes under a heading, named by its ID or by its place", async () => {
    putOld("journal.org", NOTES);
    const byId = await addNote(
      folder,
      { file: "journal.org", under: { id: "eviction-k3p9x" } },
      { title: "On the write path" },
      TIME,
    );
    expect(byId.kind).toBe("done");
    const byPlace = await addNote(
      folder,
      { file: "journal.org", under: placeOf("journal.org", "Replay") },
      { title: "Its clock" },
      TIME,
    );
    expect(byPlace.kind).toBe("done");
    const headings = parseOrg(text("journal.org")).headings.map(
      (h) => `${h.level} ${h.title} ${h.id}`,
    );
    expect(headings).toEqual([
      "1 Eviction eviction-k3p9x",
      `2 On the write path ${"id" in byId && byId.id}`,
      "1 Replay null",
      `2 Its clock ${"id" in byPlace && byPlace.id}`,
    ]);
  });

  test("makes inbox.org when it is missing, and no other file", async () => {
    const result = await addNote(
      folder,
      { file: "inbox.org", under: null },
      { title: "Ask about the clock" },
      TIME,
    );
    if (result.kind !== "done") throw new Error(JSON.stringify(result));
    expect(text("inbox.org")).toBe(
      `* Ask about the clock\n:PROPERTIES:\n:ID:       ${result.id}\n:CREATED:  [2026-12-05 Sat 17:40]\n:END:\n`,
    );
    expect(
      await addNote(
        folder,
        { file: "projects/tidepool.org", under: null },
        { title: "Lost" },
        TIME,
      ),
    ).toEqual({
      kind: "refused",
      message:
        "projects/tidepool.org is not there: ama makes only inbox.org and trash.org, so make the file first",
      texts: {},
    });
    expect(existsSync(join(dir, "projects"))).toBe(false);
  });

  test("a TODO word that the file does not know is refused, and nothing is written", async () => {
    putOld("journal.org", NOTES);
    const result = await addNote(
      folder,
      { file: "journal.org", under: null },
      { todo: "WAIT", title: "Later" },
      TIME,
    );
    expect(result.kind).toBe("refused");
    expect("message" in result && result.message).toContain(
      "which is not what the heading was to say",
    );
    expect(text("journal.org")).toBe(NOTES);
  });

  test("a file's own TODO words count, else the caller's", async () => {
    putOld("own.org", "#+TODO: WAIT | GONE\n");
    putOld("plain.org", "");
    folder.todo = { open: ["NEXT"], done: ["DONE"] };
    const note = { todo: "WAIT", title: "Own" };
    expect(
      (await addNote(folder, { file: "own.org", under: null }, note, TIME))
        .kind,
    ).toBe("done");
    expect(
      (await addNote(folder, { file: "plain.org", under: null }, note, TIME))
        .kind,
    ).toBe("refused");
    expect(
      (
        await addNote(
          folder,
          { file: "plain.org", under: null },
          { todo: "NEXT", title: "Caller's" },
          TIME,
        )
      ).kind,
    ).toBe("done");
  });
});

describe("a heading's name", () => {
  test("an ID that no heading has, or that two have", async () => {
    putOld("journal.org", NOTES);
    expect(
      await markDone(folder, "journal.org", { id: "none-xxxxx" }, TIME),
    ).toEqual({
      kind: "changed",
      message: "no heading has the ID none-xxxxx",
      texts: {},
    });
    putOld("twice.org", `${NOTES}${NOTES}`);
    expect(
      await markDone(folder, "twice.org", { id: "eviction-k3p9x" }, TIME),
    ).toEqual({
      kind: "refused",
      message: "2 headings have the ID eviction-k3p9x: give each its own",
      texts: {},
    });
  });

  test("a missing file", async () => {
    expect(
      await markDone(folder, "gone.org", { id: "eviction-k3p9x" }, TIME),
    ).toEqual({ kind: "changed", message: "gone.org is not there", texts: {} });
  });

  test("a place holds only in the text that the caller read: a change above it, or of its line, fails", async () => {
    putOld("journal.org", NOTES);
    const replay = placeOf("journal.org", "Replay");
    putOld("journal.org", `#+TITLE: Journal\n${NOTES}`);
    const above = await markDone(folder, "journal.org", replay, TIME);
    expect(above).toEqual({
      kind: "changed",
      message: "the file changed since it was read",
      texts: {},
    });
    putOld("journal.org", NOTES.replace("* Replay", "* Replays"));
    expect(await markDone(folder, "journal.org", replay, TIME)).toEqual(above);
    expect(text("journal.org")).toBe(NOTES.replace("* Replay", "* Replays"));
  });

  test("a place where no heading starts, in the text that the caller read, is refused", async () => {
    putOld("journal.org", NOTES);
    const result = await markDone(
      folder,
      "journal.org",
      { at: 1, version: textVersion(NOTES) },
      TIME,
    );
    expect(result).toEqual({
      kind: "refused",
      message: "no heading starts at 1",
      texts: {},
    });
  });

  test("among headings with the same line, a place names one of them", async () => {
    const twins = "* Notes\nmonday\n* Notes\ntuesday\n";
    putOld("twins.org", twins);
    const version = textVersion(twins);
    const second = twins.indexOf("* Notes\ntuesday");
    const result = await markDone(
      folder,
      "twins.org",
      { at: second, version },
      TIME,
    );
    expect(result.kind).toBe("done");
    expect(text("twins.org")).toBe(
      `* Notes\nmonday\n* DONE Notes\n${CLOSED}\ntuesday\n`,
    );
  });
});

describe("a file that changes between the read and the write", () => {
  test("the change tries again, and changes the heading of its ID", async () => {
    putOld("journal.org", NOTES);
    folder.todo = wordsThatWrite("journal.org", 1, "* TODO Eviction\n");
    const result = await markDone(
      folder,
      "journal.org",
      { id: "eviction-k3p9x" },
      TIME,
    );
    expect(result.kind).toBe("done");
    const after = text("journal.org");
    expect(after).toBe(
      `* TODO Eviction\n${NOTES.replace("* TODO Eviction", `* DONE Eviction\n${CLOSED}`)}`,
    );
    expect(result.texts).toEqual({ "journal.org": after });
  });

  test("a heading named by its place is then no longer there for sure", async () => {
    putOld("journal.org", NOTES);
    const replay = placeOf("journal.org", "Replay");
    folder.todo = wordsThatWrite("journal.org", 1, "* Replay\n");
    expect(await markDone(folder, "journal.org", replay, TIME)).toEqual({
      kind: "changed",
      message: "the file changed since it was read",
      texts: {},
    });
  });

  test("a file that changes at each try fails, and says so", async () => {
    putOld("journal.org", NOTES);
    folder.todo = wordsThatWrite("journal.org", 100, "\n");
    expect(
      await markDone(folder, "journal.org", { id: "eviction-k3p9x" }, TIME),
    ).toEqual({
      kind: "changed",
      message: "journal.org changed in each of 5 tries",
      texts: {},
    });
  });
});

describe("done, open again, and tags", () => {
  test("done and open again, as Emacs writes them (D50)", async () => {
    putOld("journal.org", NOTES);
    const id = { id: "eviction-k3p9x" };
    expect((await markDone(folder, "journal.org", id, TIME)).kind).toBe("done");
    expect(text("journal.org")).toBe(
      NOTES.replace("* TODO Eviction", `* DONE Eviction\n${CLOSED}`),
    );
    expect((await markOpen(folder, "journal.org", id)).kind).toBe("done");
    expect(text("journal.org")).toBe(NOTES);
  });

  test("a change that leaves the text as it was writes nothing", async () => {
    putOld("journal.org", NOTES);
    const before = text("journal.org");
    expect(
      await markOpen(folder, "journal.org", { id: "eviction-k3p9x" }),
    ).toEqual({ kind: "done", texts: {} });
    expect(text("journal.org")).toBe(before);
  });

  test("the heading's own tags, and a tag that org refuses", async () => {
    putOld("journal.org", NOTES);
    const replay = placeOf("journal.org", "Replay");
    const tag = (add: string[], remove: string[] = []) =>
      tagNote(folder, "journal.org", { id: "replay-tags" }, { add, remove });
    expect(
      (
        await tagNote(folder, "journal.org", replay, {
          add: ["clock"],
          remove: [],
        })
      ).kind,
    ).toBe("done");
    expect(text("journal.org")).toContain(`* Replay${" ".repeat(62)}:clock:\n`);
    // An add and a remove keep the other tags, also those that came since.
    putOld(
      "journal.org",
      text("journal.org").replace(
        ":clock:\n",
        ":clock:gaps:\n:PROPERTIES:\n:ID:       replay-tags\n:END:\n",
      ),
    );
    expect((await tag(["speed", "gaps"], ["clock"])).kind).toBe("done");
    expect(text("journal.org")).toContain(":gaps:speed:\n");
    // A tag with uppercase letters goes on and comes off as written.
    expect((await tag(["URGENT", "Later"])).kind).toBe("done");
    expect(text("journal.org")).toContain(":gaps:speed:URGENT:Later:\n");
    expect((await tag([], ["URGENT", "later"])).kind).toBe("done");
    expect(text("journal.org")).toContain(":gaps:speed:Later:\n");
    const refused = await tagNote(
      folder,
      "journal.org",
      { id: "eviction-k3p9x" },
      { add: ["read-path"], remove: [] },
    );
    expect(refused.kind).toBe("refused");
    expect("message" in refused && refused.message).toContain(
      '"read-path" is no tag',
    );
  });
});

describe("an ID for a link (D6)", () => {
  test("a heading without one gets one from its title, and one with one keeps it", async () => {
    putOld("journal.org", NOTES);
    const made = await giveId(
      folder,
      "journal.org",
      placeOf("journal.org", "Replay"),
    );
    expect(made).toEqual({
      kind: "done",
      id: expect.stringMatching(/^replay-[a-z0-9]+$/),
      texts: { "journal.org": text("journal.org") },
    });
    const id = made.kind === "done" ? made.id : "";
    expect(text("journal.org")).toBe(
      NOTES.replace(
        "* Replay\n",
        `* Replay\n:PROPERTIES:\n:ID:       ${id}\n:END:\n`,
      ),
    );
    // Asked again, it writes nothing.
    expect(await giveId(folder, "journal.org", { id: id ?? "" })).toEqual({
      kind: "done",
      id,
      texts: {},
    });
    expect(
      await giveId(folder, "journal.org", { id: "eviction-k3p9x" }),
    ).toEqual({ kind: "done", id: "eviction-k3p9x", texts: {} });
  });
});

describe("a card's edit", () => {
  const id = { id: "eviction-k3p9x" };
  const start = "Eviction\nEvict on the read path.";

  test("without a change of the file, it writes the edit", async () => {
    putOld("journal.org", NOTES);
    const result = await editNote(folder, "journal.org", id, {
      start,
      edited: "Eviction policy\nEvict on the write path.\n- [ ] measure",
    });
    expect(result.kind).toBe("done");
    expect(text("journal.org")).toBe(
      NOTES.replace("TODO Eviction", "TODO Eviction policy").replace(
        "Evict on the read path.",
        "Evict on the write path.\n- [ ] measure",
      ),
    );
  });

  test("with a change of the file in another place, both stay", async () => {
    const lines = "Eviction\nfirst\nsecond\nthird\nfourth";
    putOld(
      "journal.org",
      NOTES.replace("Evict on the read path.", "first\nsecond\nthird\nfourth"),
    );
    // Another writer changed the note's last line, and added a note.
    putOld(
      "journal.org",
      `${text("journal.org").replace("fourth", "FOURTH")}* Added\n`,
    );
    const result = await editNote(folder, "journal.org", id, {
      start: lines,
      edited: lines.replace("first", "FIRST"),
    });
    expect(result.kind).toBe("done");
    expect(text("journal.org")).toBe(
      `${NOTES.replace("Evict on the read path.", "FIRST\nsecond\nthird\nFOURTH")}* Added\n`,
    );
  });

  test("with a change of the same lines, it writes nothing and answers the marks", async () => {
    putOld(
      "journal.org",
      NOTES.replace("read path.", "read path, within 1 percent."),
    );
    const before = text("journal.org");
    const result = await editNote(folder, "journal.org", id, {
      start,
      edited: "Eviction\nEvict on the read path, within 2 percent.",
    });
    expect(result).toEqual({
      kind: "overlap",
      text: [
        "Eviction",
        "<<<<<<< yours",
        "Evict on the read path, within 2 percent.",
        "=======",
        "Evict on the read path, within 1 percent.",
        ">>>>>>> the file",
      ].join("\n"),
      base: "Eviction\nEvict on the read path, within 1 percent.",
      texts: {},
    });
    expect(text("journal.org")).toBe(before);
  });

  test("a text that org refuses", async () => {
    putOld("journal.org", NOTES);
    const result = await editNote(folder, "journal.org", id, {
      start,
      edited: "Eviction\n* Not a child",
    });
    expect(result.kind).toBe("refused");
    expect(text("journal.org")).toBe(NOTES);
  });
});

describe("the accept of a whole file", () => {
  test("merges the edit with a change of the file in another place", async () => {
    putOld("journal.org", NOTES);
    putOld("journal.org", `${NOTES}* Added by an agent\n`);
    const result = await acceptFile(folder, "journal.org", {
      start: NOTES,
      edited: NOTES.replace("read path.", "write path."),
    });
    const after = `${NOTES.replace("read path.", "write path.")}* Added by an agent\n`;
    expect(result).toEqual({ kind: "done", texts: { "journal.org": after } });
    expect(text("journal.org")).toBe(after);
  });

  test("with a change of the same lines, it writes nothing and answers the marks", async () => {
    putOld("journal.org", NOTES.replace("It sleeps.", "It waits."));
    const now = text("journal.org");
    const result = await acceptFile(folder, "journal.org", {
      start: NOTES,
      edited: NOTES.replace("It sleeps.", "It naps."),
    });
    expect(result).toEqual({
      kind: "overlap",
      text: NOTES.replace(
        "It sleeps.\n",
        "<<<<<<< yours\nIt naps.\n=======\nIt waits.\n>>>>>>> the file\n",
      ),
      base: now,
      texts: {},
    });
    expect(text("journal.org")).toBe(now);
  });

  test("a file that is gone", async () => {
    expect(
      (
        await acceptFile(folder, "inbox.org", {
          start: "* A\n",
          edited: "* B\n",
        })
      ).kind,
    ).toBe("changed");
    expect(existsSync(join(dir, "inbox.org"))).toBe(false);
  });

  test("an edit that started empty makes inbox.org, and no other file", async () => {
    const edit = { start: "", edited: "* Captured\n" };
    expect((await acceptFile(folder, "gone.org", edit)).kind).toBe("refused");
    expect(existsSync(join(dir, "gone.org"))).toBe(false);
    expect((await acceptFile(folder, "inbox.org", edit)).kind).toBe("done");
    expect(text("inbox.org")).toBe("* Captured\n");
  });
});

describe("a move", () => {
  const id = { id: "eviction-k3p9x" };

  test("within one file, under another heading and back to the end", async () => {
    putOld("journal.org", NOTES);
    const under = await moveNote(folder, "journal.org", id, {
      file: "journal.org",
      under: placeOf("journal.org", "Replay"),
    });
    expect(under.kind).toBe("done");
    expect(text("journal.org")).toBe(
      [
        "* Replay",
        "It sleeps.",
        "** TODO Eviction",
        ":PROPERTIES:",
        ":ID:       eviction-k3p9x",
        ":END:",
        "Evict on the read path.",
        "",
      ].join("\n"),
    );
    const back = await moveNote(folder, "journal.org", id, {
      file: "journal.org",
      under: null,
    });
    expect(back.kind).toBe("done");
    expect(parseOrg(text("journal.org")).headings.map((h) => h.level)).toEqual([
      1, 1,
    ]);
  });

  test("under a heading after it, and under itself", async () => {
    putOld("a.org", "* A\n** A1\n* B\n* C\n");
    expect(
      (
        await moveNote(folder, "a.org", placeOf("a.org", "A"), {
          file: "a.org",
          under: placeOf("a.org", "C"),
        })
      ).kind,
    ).toBe("done");
    expect(text("a.org")).toBe("* B\n* C\n** A\n*** A1\n");
    const refused = await moveNote(folder, "a.org", placeOf("a.org", "A"), {
      file: "a.org",
      under: placeOf("a.org", "A1"),
    });
    expect(refused).toEqual({
      kind: "refused",
      message: "a note cannot move under itself",
      texts: {},
    });
  });

  test("to another file: first the copy there, then the cut here", async () => {
    putOld("journal.org", NOTES);
    putOld("projects/tidepool.org", "* Tide\n");
    const result = await moveNote(folder, "journal.org", id, {
      file: "projects/tidepool.org",
      under: placeOf("projects/tidepool.org", "Tide"),
    });
    const tide = [
      "* Tide",
      "** TODO Eviction",
      ":PROPERTIES:",
      ":ID:       eviction-k3p9x",
      ":END:",
      "Evict on the read path.",
      "",
    ].join("\n");
    const journal = "* Replay\nIt sleeps.\n";
    expect(result).toEqual({
      kind: "done",
      texts: { "projects/tidepool.org": tide, "journal.org": journal },
    });
    expect(text("projects/tidepool.org")).toBe(tide);
    expect(text("journal.org")).toBe(journal);
  });

  test("into a file that is not there, and into inbox.org, which ama makes", async () => {
    putOld("journal.org", NOTES);
    expect(
      (
        await moveNote(folder, "journal.org", id, {
          file: "x.org",
          under: null,
        })
      ).kind,
    ).toBe("refused");
    expect(text("journal.org")).toBe(NOTES);
    expect(
      (
        await moveNote(folder, "journal.org", id, {
          file: "inbox.org",
          under: null,
        })
      ).kind,
    ).toBe("done");
    expect(text("inbox.org")).toStartWith("* TODO Eviction\n");
  });

  test("when the note changed here after the copy, the cut fails, and the note stays in both files", async () => {
    // The file's own words, so that only the other file's parse writes.
    const journal = `#+TODO: TODO | DONE\n${NOTES}`;
    putOld("journal.org", journal);
    putOld("projects/tidepool.org", "* Tide\n");
    const edited = journal.replace("read path.", "read path, edited.");
    folder.todo = {
      get open() {
        if (text("journal.org") === journal) putOld("journal.org", edited);
        return ["TODO"];
      },
      done: ["DONE"],
    };
    const result = await moveNote(folder, "journal.org", id, {
      file: "projects/tidepool.org",
      under: null,
    });
    const tide = text("projects/tidepool.org");
    expect(tide).toContain("Evict on the read path.");
    expect(result).toEqual({
      kind: "changed",
      message:
        "the note changed in journal.org during the move: the note is now in both projects/tidepool.org and journal.org",
      texts: { "projects/tidepool.org": tide },
    });
    expect(text("journal.org")).toBe(edited);
  });

  test("when the copy fails, nothing is written", async () => {
    putOld("journal.org", NOTES);
    putOld("projects/tidepool.org", "* Tide\n");
    const result = await moveNote(folder, "journal.org", id, {
      file: "projects/tidepool.org",
      under: { id: "none-xxxxx" },
    });
    expect(result).toEqual({
      kind: "changed",
      message: "no heading has the ID none-xxxxx",
      texts: {},
    });
    expect(text("journal.org")).toBe(NOTES);
    expect(text("projects/tidepool.org")).toBe("* Tide\n");
  });
});

describe("a delete", () => {
  test("moves the subtree to the end of trash.org, which ama makes, with where it came from (D31)", async () => {
    putOld(
      "projects/tidepool.org",
      "* Tide\n** TODO Drop :x:\ntext\n*** Child\n* Keep\n",
    );
    const result = await deleteNote(
      folder,
      "projects/tidepool.org",
      placeOf("projects/tidepool.org", "Drop"),
      TIME,
    );
    expect(result.kind).toBe("done");
    expect(text("trash.org")).toBe(
      [
        `* TODO Drop${" ".repeat(63)}:x:`,
        ":PROPERTIES:",
        ":AMA_DELETED_FROM: projects/tidepool.org [2026-12-05 Sat 17:40]",
        ":END:",
        "text",
        "** Child",
        "",
      ].join("\n"),
    );
    expect(text("projects/tidepool.org")).toBe("* Tide\n* Keep\n");
    // A second one goes after the first.
    await deleteNote(
      folder,
      "projects/tidepool.org",
      placeOf("projects/tidepool.org", "Keep"),
      TIME,
    );
    expect(parseOrg(text("trash.org")).headings.map((h) => h.title)).toEqual([
      "Drop",
      "Child",
      "Keep",
    ]);
  });

  test("an erase cuts the subtree out without a copy, also in trash.org", async () => {
    putOld("trash.org", "* Old\n** Child\n* Keep\n");
    const result = await eraseNote(
      folder,
      "trash.org",
      placeOf("trash.org", "Old"),
    );
    expect(result.kind).toBe("done");
    expect(text("trash.org")).toBe("* Keep\n");
  });

  test("a note in trash.org is refused", async () => {
    putOld("trash.org", "* Old\n");
    expect(
      await deleteNote(folder, "trash.org", placeOf("trash.org", "Old"), TIME),
    ).toEqual({
      kind: "refused",
      message: "the note is in trash.org already: empty it in the file",
      texts: {},
    });
  });
});
