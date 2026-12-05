import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type FolderChange,
  QUIET_MS,
  readText,
  type Stamp,
  walkFolder,
  watchFolder,
  writeText,
} from "./files.ts";

// A watch test waits for a report, never for a time. Under load a report can
// take long, so these tests get more than bun's 5 s.
const SLOW = 30_000;

let dir: string;
/** Ends the test's watch. */
let stop = () => {};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-notes-files-"));
});
afterEach(async () => {
  // The watch first: it makes a folder that went away.
  stop();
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

/**
 * A watch of the folder, with all that it reported put together: `files` is
 * the folder as its caller knows it. The test's end ends it.
 */
function watching(folder = dir) {
  const abort = new AbortController();
  stop = () => abort.abort();
  const reports: FolderChange[] = [];
  const files = new Map<string, Stamp>();
  let conflicts: string[] = [];
  let failing: string | null = null;
  let wake = () => {};
  const started = watchFolder(folder, abort.signal, (change) => {
    if (failing !== null && change.changed.has(failing)) {
      failing = null;
      throw new Error("made up");
    }
    reports.push(change);
    for (const path of change.gone) files.delete(path);
    for (const [path, stamp] of change.changed) files.set(path, stamp);
    conflicts = change.conflicts;
    wake();
  });
  return {
    started,
    reports,
    files,
    conflicts: () => conflicts,
    stop: () => abort.abort(),
    /** Makes the next report that holds the file `path` fail. */
    failOn(path: string): void {
      failing = path;
    },
    /** Waits until `done` holds, and looks after each report and each `wake`. */
    async until(done: () => boolean): Promise<void> {
      while (!done()) await new Promise<void>((resolve) => (wake = resolve));
    },
    wake: () => wake(),
    /** Waits until the caller knows the folder as a walk finds it now, with these files. */
    async untilKnown(paths: string[]): Promise<void> {
      const now = await walkFolder(folder);
      expect([...now.files.keys()]).toEqual(paths);
      await this.until(() => Bun.deepEquals(files, now.files));
    },
  };
}

describe("the watch", () => {
  let watch: ReturnType<typeof watching>;

  test(
    "reports each of the nine kinds of change",
    async () => {
      putOld("a.org", "* A\n");
      watch = watching();
      await watch.started;
      expect(watch.reports).toHaveLength(1);
      await watch.untilKnown(["a.org"]);

      // 1: a write in place.
      put("a.org", "* A\nmore\n");
      await watch.untilKnown(["a.org"]);

      // 2: a rename over a file.
      put("a.org.tmp", "* A, renamed over\n");
      renameSync(join(dir, "a.org.tmp"), join(dir, "a.org"));
      await watch.untilKnown(["a.org"]);

      // 3: a new file.
      put("b.org", "* B\n");
      await watch.untilKnown(["a.org", "b.org"]);

      // 4: new nested folders with a file at once.
      put("x/y/z/c.org", "* C\n");
      await watch.untilKnown(["a.org", "b.org", "x/y/z/c.org"]);

      // 5: a later write there.
      put("x/y/z/c.org", "* C\nmore\n");
      await watch.untilKnown(["a.org", "b.org", "x/y/z/c.org"]);

      // 6: a moved file.
      renameSync(join(dir, "b.org"), join(dir, "x/b.org"));
      await watch.untilKnown(["a.org", "x/b.org", "x/y/z/c.org"]);

      // 7: a deleted file.
      unlinkSync(join(dir, "x/b.org"));
      await watch.untilKnown(["a.org", "x/y/z/c.org"]);

      // 8: a moved folder.
      renameSync(join(dir, "x/y"), join(dir, "w"));
      await watch.untilKnown(["a.org", "w/z/c.org"]);

      // 9: a write in the moved folder.
      put("w/z/c.org", "* C\nagain, in its new place\n");
      await watch.untilKnown(["a.org", "w/z/c.org"]);

      // Each change came once: a stamp that the caller knows is not reported again.
      const paths = watch.reports.flatMap((r) => [
        ...r.changed.keys(),
        ...r.gone,
      ]);
      expect(paths.sort()).toEqual(
        // a.org at the start and for 1 and 2, b.org for 3 and 6, x/b.org for
        // 6 and 7, x/y/z/c.org for 4, 5, and 8, and w/z/c.org for 8 and 9.
        ["a.org", "a.org", "a.org", "b.org", "b.org"].concat(
          ["w/z/c.org", "w/z/c.org", "x/b.org", "x/b.org"],
          ["x/y/z/c.org", "x/y/z/c.org", "x/y/z/c.org"],
        ),
      );
    },
    SLOW,
  );

  test(
    "reports a write of ama as it reports one of Emacs",
    async () => {
      putOld("a.org", "* A\n");
      watch = watching();
      await watch.started;
      expect(await writeText(dir, "a.org", "* A\n* B\n", "* A\n")).toBe(true);
      expect(await writeText(dir, "agents/x/ama.org", "* New\n", null)).toBe(
        true,
      );
      await watch.untilKnown(["a.org", "agents/x/ama.org"]);
    },
    SLOW,
  );

  test(
    "reports a file only when it is quiet",
    async () => {
      put("fresh.org", "* Written right before the watch\n");
      watch = watching();
      await watch.started;
      put("a.org", "* A\n");
      await watch.until(
        () => watch.files.has("a.org") && watch.files.has("fresh.org"),
      );
      for (const stamp of watch.files.values())
        expect(Date.now() - stamp.mtimeMs).toBeGreaterThanOrEqual(QUIET_MS);
    },
    SLOW,
  );

  test(
    "reports the conflict copies when they change",
    async () => {
      const copy = "a.sync-conflict-20261205-101502-ABCDEFG.org";
      putOld("a.org", "* A\n");
      putOld(copy, "* A2\n");
      watch = watching();
      await watch.started;
      expect(watch.reports).toEqual([
        {
          changed: new Map([["a.org", expect.anything()]]),
          gone: [],
          conflicts: [copy],
        },
      ]);
      unlinkSync(join(dir, copy));
      await watch.until(() => watch.conflicts().length === 0);
      expect(watch.reports[1]).toEqual({
        changed: new Map(),
        gone: [],
        conflicts: [],
      });
    },
    SLOW,
  );

  test(
    "makes a folder that does not exist yet, and first reports it as empty",
    async () => {
      const folder = join(dir, "org/ama-notes");
      watch = watching(folder);
      await watch.started;
      expect(existsSync(folder)).toBe(true);
      expect(watch.reports).toEqual([
        { changed: new Map(), gone: [], conflicts: [] },
      ]);
      mkdirSync(join(folder, "projects"));
      writeFileSync(join(folder, "projects/a.org"), "* A\n");
      await watch.untilKnown(["projects/a.org"]);
    },
    SLOW,
  );

  test(
    "follows a folder that takes the place of a removed one",
    async () => {
      putOld("a.org", "* A\n");
      watch = watching();
      await watch.started;
      rmSync(dir, { recursive: true });
      await watch.untilKnown([]);
      put("b.org", "* B\n");
      await watch.untilKnown(["b.org"]);
    },
    SLOW,
  );

  test(
    "looks again by itself while a folder is not quiet",
    async () => {
      // Right after a folder appeared, the watch gives no hint of a write in
      // it now and then. Here it never gives one: the write goes through a
      // second name of the file, outside the folder. And the clock stands at
      // the folder's time, so the folder is not quiet however late a walk is.
      const outside = await mkdtemp(join(tmpdir(), "ama-notes-outside-"));
      try {
        putOld("new/a.org", "* A\n");
        linkSync(join(dir, "new/a.org"), join(outside, "a.org"));
        setSystemTime(new Date(statSync(join(dir, "new")).mtimeMs));
        watch = watching();
        await watch.started;
        expect(watch.files.get("new/a.org")?.size).toBe(4);
        writeFileSync(join(outside, "a.org"), "* A\nmore\n");
        utimesSync(join(outside, "a.org"), 0, 0);
        await watch.until(() => watch.files.get("new/a.org")?.size === 9);
      } finally {
        setSystemTime();
        await rm(outside, { recursive: true, force: true });
      }
    },
    SLOW,
  );

  test(
    "runs its reports one at a time, and what changes during one comes with the next",
    async () => {
      putOld("a.org", "* A\n");
      const abort = new AbortController();
      stop = () => abort.abort();
      const reports: string[][] = [];
      let running = 0;
      let reported = () => {};
      let release = () => {};
      const first = new Promise<void>((resolve) => (reported = resolve));
      const started = watchFolder(dir, abort.signal, async (change) => {
        expect(++running).toBe(1);
        reports.push([...change.changed.keys()]);
        reported();
        // Only the first report waits, for the test.
        if (reports.length === 1)
          await new Promise<void>((resolve) => (release = resolve));
        running--;
      });
      await first;
      // Five changes, each a hint, while the first report runs.
      for (const name of ["b", "c", "d", "e", "f"])
        putOld(`${name}.org`, "* X\n");
      const second = new Promise<void>((resolve) => (reported = resolve));
      release();
      await started;
      await second;
      expect(reports).toEqual([
        ["a.org"],
        ["b.org", "c.org", "d.org", "e.org", "f.org"],
      ]);
    },
    SLOW,
  );

  test(
    "a change whose report failed comes again with the next walk",
    async () => {
      putOld("a.org", "* A\n");
      watch = watching();
      await watch.started;
      const logged = console.error;
      const errors: unknown[] = [];
      console.error = (...args) => {
        errors.push(args);
        watch.wake();
      };
      try {
        // The first report of b.org fails, as a caller's read of it can.
        watch.failOn("b.org");
        putOld("b.org", "* B\n");
        await watch.until(() => errors.length === 1);
        expect(watch.files.has("b.org")).toBe(false);
        putOld("c.org", "* C\n");
        await watch.untilKnown(["a.org", "b.org", "c.org"]);
      } finally {
        console.error = logged;
      }
      expect(errors).toEqual([[`the walk of ${dir} failed: made up`]]);
    },
    SLOW,
  );

  test(
    "ends with its signal",
    async () => {
      putOld("a.org", "* A\n");
      const ended = watching();
      await ended.started;
      ended.stop();
      // A second watch sees two changes, one after the other. The first
      // watch had the time to report them, if it still ran.
      watch = watching();
      await watch.started;
      put("b.org", "* B\n");
      await watch.untilKnown(["a.org", "b.org"]);
      put("c.org", "* C\n");
      await watch.untilKnown(["a.org", "b.org", "c.org"]);
      expect(ended.reports).toHaveLength(1);
    },
    SLOW,
  );

  test("starts nothing with a signal that has ended", async () => {
    const folder = join(dir, "none");
    const reports: FolderChange[] = [];
    await watchFolder(folder, AbortSignal.abort(), (change) => {
      reports.push(change);
    });
    expect(reports).toEqual([]);
    expect(existsSync(folder)).toBe(false);
  });

  test("fails at its start when it cannot make the folder", async () => {
    put("file", "");
    const abort = new AbortController();
    await expect(
      watchFolder(join(dir, "file/notes"), abort.signal, () => {}),
    ).rejects.toThrow();
  });
});
