import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  QUIET_MS,
  readText,
  type Stamp,
  walkFolder,
  writeText,
} from "./files.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-notes-files-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes a file of the folder in place, as Emacs does, with the folders that it needs. */
function put(path: string, text: string | Uint8Array): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** Writes a file whose last write is long ago, so it is quiet at once. */
function putOld(path: string, text: string | Uint8Array): void {
  put(path, text);
  const before = Date.now() / 1000 - 3600;
  utimesSync(join(dir, path), before, before);
}

const text = (path: string) => readFileSync(join(dir, path), "utf8");

/** Every file and folder under the folder, also the hidden ones. */
const everything = () =>
  (readdirSync(dir, { recursive: true }) as string[]).sort();

describe("the walk", () => {
  test("lists the org files of the folder and its subfolders, with their stamps", async () => {
    putOld("inbox.org", "* A\n");
    putOld("projects/tidepool.org", "* Tide\nälter\n");
    putOld("agents/github.com/acme/tidepool/ama.org", "");
    const walk = await walkFolder(dir);
    expect([...walk.files.keys()]).toEqual([
      "agents/github.com/acme/tidepool/ama.org",
      "inbox.org",
      "projects/tidepool.org",
    ]);
    expect(walk.conflicts).toEqual([]);
    expect([...walk.folders.keys()].sort()).toEqual(
      ["", "agents", "agents/github.com", "agents/github.com/acme"].concat([
        "agents/github.com/acme/tidepool",
        "projects",
      ]),
    );
    expect(walk.folders.get("projects")).toBe(
      statSync(join(dir, "projects")).mtimeMs,
    );
    const stats = statSync(join(dir, "projects/tidepool.org"));
    expect(walk.files.get("projects/tidepool.org")).toEqual({
      size: 14,
      mtimeMs: stats.mtimeMs,
    });
    expect(
      walk.files.get("agents/github.com/acme/tidepool/ama.org")?.size,
    ).toBe(0);
  });

  test("leaves out Syncthing's conflict copies, and reports them", async () => {
    putOld("inbox.org", "* A\n");
    putOld("inbox.sync-conflict-20261205-101502-ABCDEFG.org", "* A2\n");
    putOld("projects/tide.sync-conflict-20261204-080000-HIJKLMN.org", "* T\n");
    expect(await walkFolder(dir)).toEqual({
      files: new Map([["inbox.org", expect.anything()]]),
      conflicts: [
        "inbox.sync-conflict-20261205-101502-ABCDEFG.org",
        "projects/tide.sync-conflict-20261204-080000-HIJKLMN.org",
      ],
      folders: expect.anything(),
    });
  });

  test("passes by what is no notes file", async () => {
    putOld("a.org", "* A\n");
    putOld("folder.org/in.org", "* In a folder that is named like a file\n");
    // Emacs's files beside a.org: its lock, a link that points nowhere, its
    // auto-save file, and its backup.
    symlinkSync("robert@storm.4711:1764932100", join(dir, ".#a.org"));
    putOld("#a.org#", "* A\n");
    putOld("a.org~", "* A\n");
    // Syncthing's folders: old versions of the notes, and its marker.
    putOld(".stversions/a~20261205-101502.org", "* A, older\n");
    putOld(".stfolder/syncthing-folder-abc.txt", "");
    putOld(".syncthing.a.org.tmp", "* A, half\n");
    // The temporary file of a write, hidden files, and other files.
    putOld(".a.org.4711.tmp", "* A\n");
    putOld(".hidden.org", "* H\n");
    putOld(".git/config.org", "");
    putOld("notes.md", "# No org\n");
    putOld("org", "");
    putOld("a.org.bak", "");
    // Links, to a file and to a folder.
    symlinkSync("a.org", join(dir, "link.org"));
    symlinkSync("folder.org", join(dir, "linked"));
    expect(await walkFolder(dir)).toEqual({
      files: new Map([
        ["a.org", expect.anything()],
        ["folder.org/in.org", expect.anything()],
      ]),
      conflicts: [],
      folders: new Map([
        ["", expect.anything()],
        ["folder.org", expect.anything()],
      ]),
    });
  });

  test("a folder that does not exist is an empty one", async () => {
    expect(await walkFolder(join(dir, "none"))).toEqual({
      files: new Map(),
      conflicts: [],
      folders: new Map(),
    });
  });
});

describe("the read", () => {
  test("gives the whole text with the stamp that the walk gives", async () => {
    putOld("projects/tidepool.org", "* Tide\nälter → neuer\n");
    const read = await readText(dir, "projects/tidepool.org");
    expect(read?.text).toBe("* Tide\nälter → neuer\n");
    const walk = await walkFolder(dir);
    expect(read?.stamp).toEqual(
      walk.files.get("projects/tidepool.org") as Stamp,
    );
  });

  test("gives null without the file, and for a folder or a link of its name", async () => {
    putOld("a.org", "* A\n");
    mkdirSync(join(dir, "folder.org"));
    symlinkSync("a.org", join(dir, "link.org"));
    expect(await readText(dir, "none.org")).toBeNull();
    expect(await readText(dir, "none/a.org")).toBeNull();
    expect(await readText(dir, "a.org/b.org")).toBeNull();
    expect(await readText(dir, "folder.org")).toBeNull();
    expect(await readText(dir, "link.org")).toBeNull();
  });

  test("keeps a text's bytes: line ends and a byte order mark", async () => {
    putOld("dos.org", "﻿* A\r\nb\r\n");
    expect((await readText(dir, "dos.org"))?.text).toBe("﻿* A\r\nb\r\n");
  });

  test("fails on a file that is no UTF-8 text", async () => {
    putOld("latin.org", new Uint8Array([0x2a, 0x20, 0xe4, 0x0a]));
    await expect(readText(dir, "latin.org")).rejects.toThrow(
      "latin.org is no UTF-8 text",
    );
  });

  test("waits until the file is quiet", async () => {
    put("a.org", "* Half");
    const reading = readText(dir, "a.org");
    // Still within the same task as the first write, as a second piece of it.
    put("a.org", "* Half, and the rest\n");
    const read = await reading;
    expect(read?.text).toBe("* Half, and the rest\n");
    expect(
      Date.now() - (read as { stamp: Stamp }).stamp.mtimeMs,
    ).toBeGreaterThanOrEqual(QUIET_MS);
  });

  test("refuses a path that the walk would not list", async () => {
    putOld("a.org", "* A\n");
    putOld("notes.md", "# No org\n");
    for (const path of [
      "notes.md",
      "../a.org",
      "x/../a.org",
      "./a.org",
      "/a.org",
      join(dir, "a.org"),
      "x//a.org",
      ".hidden.org",
      ".stversions/a.org",
      "a.sync-conflict-20261205-101502-ABCDEFG.org",
      "",
    ]) {
      await expect(readText(dir, path)).rejects.toThrow("is no notes file");
      await expect(writeText(dir, path, "x", null)).rejects.toThrow(
        "is no notes file",
      );
    }
    expect(everything()).toEqual(["a.org", "notes.md"]);
  });
});

describe("the write", () => {
  test("replaces the text that it names, and keeps the file's mode", async () => {
    putOld("a.org", "* A\n");
    chmodSync(join(dir, "a.org"), 0o640);
    expect(await writeText(dir, "a.org", "* A\n* B\n", "* A\n")).toBe(true);
    expect(text("a.org")).toBe("* A\n* B\n");
    expect(statSync(join(dir, "a.org")).mode & 0o7777).toBe(0o640);
    // The temporary file is gone.
    expect(everything()).toEqual(["a.org"]);
  });

  test("fails and changes nothing when the file holds another text", async () => {
    putOld("a.org", "* A, as Emacs saved it\n");
    expect(await writeText(dir, "a.org", "* B\n", "* A\n")).toBe(false);
    expect(text("a.org")).toBe("* A, as Emacs saved it\n");
    expect(everything()).toEqual(["a.org"]);
  });

  test("fails when the file is gone, and makes no folder for it", async () => {
    putOld("a.org", "* A\n");
    expect(await writeText(dir, "b.org", "* B\n", "* A\n")).toBe(false);
    expect(await writeText(dir, "x/y/b.org", "* B\n", "* A\n")).toBe(false);
    expect(everything()).toEqual(["a.org"]);
  });

  test("makes a new file, with the folders that it needs", async () => {
    const path = "agents/github.com/acme/tidepool/ama.org";
    expect(await writeText(dir, path, "#+ama_project: x\n", null)).toBe(true);
    expect(text(path)).toBe("#+ama_project: x\n");
    expect([...(await walkFolder(dir)).files.keys()]).toEqual([path]);
    expect(readdirSync(join(dir, dirname(path)))).toEqual(["ama.org"]);
  });

  test("fails for a new file that exists by then", async () => {
    putOld("inbox.org", "* The note of another agent\n");
    expect(await writeText(dir, "inbox.org", "* Mine\n", null)).toBe(false);
    expect(text("inbox.org")).toBe("* The note of another agent\n");
    expect(everything()).toEqual(["inbox.org"]);
  });

  test("of two writes to one file at once, one fails", async () => {
    putOld("a.org", "* A\n");
    expect(
      await Promise.all([
        writeText(dir, "a.org", "* A\n* One\n", "* A\n"),
        writeText(dir, "a.org", "* A\n* Two\n", "* A\n"),
        writeText(dir, "new.org", "* One\n", null),
        writeText(dir, "new.org", "* Two\n", null),
      ]),
    ).toEqual([true, false, true, false]);
    expect(text("a.org")).toBe("* A\n* One\n");
    expect(text("new.org")).toBe("* One\n");
    // The one that failed reads again, and then writes.
    expect(
      await writeText(dir, "a.org", "* A\n* One\n* Two\n", text("a.org")),
    ).toBe(true);
    expect(text("a.org")).toBe("* A\n* One\n* Two\n");
    expect(everything()).toEqual(["a.org", "new.org"]);
  });

  test("a write that fails does not hold up the next one", async () => {
    mkdirSync(join(dir, "folder.org"));
    const first = writeText(dir, "folder.org", "* A\n", null);
    const second = writeText(dir, "folder.org", "* B\n", null);
    await expect(first).rejects.toThrow(
      "folder.org exists and is no plain file",
    );
    await expect(second).rejects.toThrow(
      "folder.org exists and is no plain file",
    );
    expect(everything()).toEqual(["folder.org"]);
  });

  test("replaces no link", async () => {
    putOld("a.org", "* A\n");
    symlinkSync("a.org", join(dir, "link.org"));
    expect(await writeText(dir, "link.org", "* B\n", "* A\n")).toBe(false);
    await expect(writeText(dir, "link.org", "* B\n", null)).rejects.toThrow(
      "link.org exists and is no plain file",
    );
    expect(text("a.org")).toBe("* A\n");
    expect(everything()).toEqual(["a.org", "link.org"]);
  });
});
