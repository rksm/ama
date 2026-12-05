// Browser check of the notes page (ORG-NOTES.org, "The notes page"), in
// headless Chrome. Run it with `just keys`.
//
// A test dashboard reads made-up org files from its own notes folder: the
// folder "notes" of its state folder, since its config sets no notes-dir.
// The check walks the tree with its keys, opens and closes folders and
// files, and goes into the document and back, which follows the selected
// row. It changes a file on disk and sees the tree and the document follow
// without a reload, reloads the page and comes back to the same place, and
// shows one part at a time in a narrow window.
//
// In the rendered document it moves the cursor and reads its place in the
// source, folds, ticks a task, follows each kind of link and comes back
// with Back, and runs each command of a heading, with the file on disk
// after it. A long file of 2 MB checks the cursor, a jump, the scrollbar,
// and a change on disk, and logs how long they take.
// It starts one fake agent, which an agent link and a tie name.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  cdp,
  js,
  load,
  press,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
  untilClipboard,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("notes");
const FOLDER = join(session.dir, "state", "notes");

setDefaultTimeout(CHECK_MS);

/** Lines of filler, so that the document scrolls. */
const filler = (n: number) =>
  Array.from({ length: n }, (_, k) => `Line ${k + 1} of the notes.`).join("\n");

const INBOX = `#+TITLE: Inbox

* TODO Call the plumber
* DONE Return the books
CLOSED: [2026-12-04 Fri 10:00]
* Ideas                                                               :idea:
** A kiln timer
`;

const TIDEPOOL = `#+TITLE: Tidepool

* Replay speed                                                      :replay:
:PROPERTIES:
:ID:       replay-speed-a1b2c
:AMA_SOURCE: ama:local:work#52040.0.mx7l3b2c
:AMA_FROM: reply at 14:12 · tidepool
:END:
Does it sleep through the gaps?
${filler(60)}
* Cache eviction
Evict on the write path.
${filler(60)}
* Cache eviction
The second heading of that title.
${filler(60)}
`;

const SUMMARY = `* TODO Write the summary
`;

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

/** The rows of the tree, by their keys. */
const rows = () => js<string[]>(ROWS);
const ROWS = `[...document.querySelectorAll("#rows .row")].map((r) => r.dataset.key)`;
/** The text of the row with the key `key`. */
const rowText = (key: string) =>
  js<string>(
    `document.querySelector('#rows .row[data-key=${JSON.stringify(key)}]')?.textContent ?? ""`,
  );
/** The address's hash, which names the document's file and heading. */
const place = () =>
  js<Record<string, string>>(
    "Object.fromEntries(new URLSearchParams(location.hash.slice(1)))",
  );
/**
 * Where the document shows the row `key`'s place: the top of its heading's
 * line, or of the file, from the document's top, with the line's text, and
 * whether the document is scrolled to its end.
 */
const placeShown = (key: string) =>
  js<{ y: number; line: string; end: boolean } | null>(`(() => {
    const doc = document.querySelector("#doc");
    const block = doc.querySelector(\`[data-key="\${CSS.escape(${JSON.stringify(key)})}"]\`);
    const line = block?.matches(".org-section") ? block.querySelector(":scope > .org-h") : doc.querySelector(".org-file");
    if (!line) return null;
    return {
      y: line.getBoundingClientRect().top - doc.getBoundingClientRect().top,
      line: line.matches(".org-h") ? line.textContent : "",
      end: doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 1,
    };
  })()`);
const inDocument = () =>
  js<boolean>(
    `document.querySelector(".notes-page").classList.contains("in-document")`,
  );
const shows = (selector: string) =>
  js<boolean>(`!!document.querySelector("${selector}")?.checkVisibility()`);

/**
 * Waits until the selected row is `key` and the document shows its place
 * at its top, or as far up as the document scrolls. A heading's line holds
 * `line`, as the document renders it.
 */
async function untilShows(key: string, line = "") {
  await until(
    `document.querySelector("#rows .row.selected")?.dataset.key === ${JSON.stringify(key)}`,
  );
  await waitFor(async () => {
    const top = await placeShown(key);
    return (
      top !== null &&
      top.line === line &&
      top.y >= -1 &&
      (top.y < 30 || (top.end && top.y < 600))
    );
  }, `the document at ${key}`);
}

/** Gives the page a window of this width, and waits until it rendered twice. */
async function setWidth(width: number) {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
}

/** Where the file-opener of the check's config writes its arguments, in place of Emacs. */
const EMACS = join(session.dir, "emacs");

beforeAll(async () => {
  session.start();
  // A link to another site goes to the server's opener, a stand-in that
  // writes it down, and the file-opener is a command that writes its
  // arguments down.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `open-links: desktop\nfile-opener: "printf '%s\\n' >>${EMACS}"\n`,
  );
  const workspace = await session.workspace("notes", "notes", "/tmp");
  await session.agent("work", workspace, { folder: "/tmp" });
  mkdirSync(join(FOLDER, "projects"), { recursive: true });
  mkdirSync(join(FOLDER, "reports", "q4"), { recursive: true });
  await Bun.write(join(FOLDER, "inbox.org"), INBOX);
  await Bun.write(join(FOLDER, "projects", "tidepool.org"), TIDEPOOL);
  await Bun.write(join(FOLDER, "reports", "q4", "summary.org"), SUMMARY);
  // A conflict copy of Syncthing, which the tree lists as a problem.
  await Bun.write(
    join(FOLDER, "inbox.sync-conflict-20261205-101010-ABCDEFG.org"),
    INBOX,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/org/tree", base));
    const tree = (await res.json()) as { files: unknown[] };
    return tree.files.length === 3;
  }, "the notes folder");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await setWidth(1400);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("the tree shows the folders and the files, each file with its counts, and a problem", async () => {
  await load(new URL("/notes", base).href);
  await until(`document.querySelectorAll("#rows .row").length === 4`);
  expect(await rows()).toEqual([
    "d:projects",
    "d:reports",
    "f:inbox.org",
    "f:inbox.sync-conflict-20261205-101010-ABCDEFG.org",
  ]);
  expect(await rowText("f:inbox.org")).toBe("▸inbox.org4");
  expect(
    await rowText("f:inbox.sync-conflict-20261205-101010-ABCDEFG.org"),
  ).toContain("conflict");
  expect(await js<string>(`document.querySelector("#doc").textContent`)).toBe(
    "Pick a file in the tree.",
  );
});

test("n, p, and the arrows move, → and TAB open, ← closes, and the document follows", async () => {
  await press("n");
  expect(await selected()).toEqual(["d:projects"]);
  await press("<right>");
  await until(`document.querySelectorAll("#rows .row").length === 5`);
  await press("<down>");
  // The file's row: its count of headings, and of those with a tie.
  expect(await selected()).toEqual(["f:projects/tidepool.org"]);
  expect(await rowText("f:projects/tidepool.org")).toBe("▸tidepool.org3 ↗1");
  await untilShows("f:projects/tidepool.org");
  expect(await text("#doc h1.org-title")).toBe("Tidepool");
  expect(await place()).toEqual({ file: "projects/tidepool.org" });
  // TAB opens the file: its headings, each with its tags and its tie.
  await press("TAB");
  await until(`document.querySelectorAll("#rows .row").length === 8`);
  await press("n");
  await untilShows(
    "h:projects/tidepool.org::id:replay-speed-a1b2c",
    "Replay speed",
  );
  expect(await rowText("h:projects/tidepool.org::id:replay-speed-a1b2c")).toBe(
    "Replay speed↗replay",
  );
  expect(await place()).toEqual({
    file: "projects/tidepool.org",
    heading: "id:replay-speed-a1b2c",
  });
  // A heading without an ID is named by its title, and the second of a
  // title by its count too.
  await press("n n");
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction::2",
    "Cache eviction",
  );
  expect(await place()).toEqual({
    file: "projects/tidepool.org",
    heading: "*Cache eviction::2",
  });
  await press("<up>");
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "Cache eviction",
  );
  // ← on a heading goes to the file, and ← there closes it.
  await press("<left>");
  expect(await selected()).toEqual(["f:projects/tidepool.org"]);
  await press("<left>");
  await until(`document.querySelectorAll("#rows .row").length === 5`);
  // ← on a closed file goes to its folder, and ← there closes it.
  await press("<left>");
  expect(await selected()).toEqual(["d:projects"]);
  await press("<left>");
  await until(`document.querySelectorAll("#rows .row").length === 4`);
  // The TODO words of the inbox.
  await press("M->");
  await press("p TAB");
  await until(`document.querySelectorAll("#rows .row").length === 8`);
  expect(await rowText("h:inbox.org::*Call the plumber")).toBe(
    "TODOCall the plumber",
  );
  expect(
    await js<string>(
      `document.querySelector('#rows .row[data-key="h:inbox.org::*Return the books"] .word').className`,
    ),
  ).toBe("word done");
});

test("RET goes into the document, where n and p step through the headings, and u and s-b go back to the tree", async () => {
  await press("n");
  await untilShows("h:inbox.org::*Call the plumber", "TODOCall the plumber");
  await press("RET");
  expect(await inDocument()).toBe(true);
  await press("n n");
  await untilShows("h:inbox.org::*Ideas", "Ideas");
  await press("p");
  await untilShows("h:inbox.org::*Return the books", "DONEReturn the books");
  expect(await inDocument()).toBe(true);
  await press("u");
  expect(await inDocument()).toBe(false);
  // n moves the tree's selection again.
  await press("n");
  await untilShows("h:inbox.org::*Ideas", "Ideas");
  await press("s-f");
  expect(await inDocument()).toBe(true);
  await press("s-b");
  expect(await inDocument()).toBe(false);
});

test("a change of a file on disk shows without a reload, and the tree keeps its selection and its open folders, and the document its line at the top", async () => {
  await press("M-<");
  await press("<right> <down> <right>");
  await press("<down> <down>");
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "Cache eviction",
  );
  const before = await placeShown("h:projects/tidepool.org::*Cache eviction");
  // A new heading at the top of the file, and a new file in the open folder.
  await Bun.write(
    join(FOLDER, "projects", "tidepool.org"),
    TIDEPOOL.replace(
      "* Replay speed",
      "* TODO New first heading\n* Replay speed",
    ),
  );
  await Bun.write(join(FOLDER, "projects", "alpha.org"), "* Alpha\n");
  await until(
    `!!document.querySelector('#rows .row[data-key="h:projects/tidepool.org::*New first heading"]')`,
  );
  await until(
    `!!document.querySelector('#rows .row[data-key="f:projects/alpha.org"]')`,
  );
  expect(await selected()).toEqual([
    "h:projects/tidepool.org::*Cache eviction",
  ]);
  expect(await rowText("f:projects/tidepool.org")).toBe("▾tidepool.org4 ↗1");
  // The document shows the new text, and the heading's line stays where
  // it stood.
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("New first heading")`,
  );
  const now = await placeShown("h:projects/tidepool.org::*Cache eviction");
  expect(Math.abs((now?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(2);
  expect(await rows()).toContain("d:reports");
});

test("a reload comes back to the same file, heading, open folders, and part", async () => {
  await press("RET");
  const before = await place();
  const opened = await rows();
  await js("window.old = true; location.reload()");
  await until(`!window.old && !!document.querySelector("#rows .row.selected")`);
  expect(await place()).toEqual(before);
  expect(await rows()).toEqual(opened);
  expect(await selected()).toEqual([
    "h:projects/tidepool.org::*Cache eviction",
  ]);
  expect(await inDocument()).toBe(true);
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "Cache eviction",
  );
  // From another page and back, the window comes back to its place too.
  await press("q");
  await until(`location.pathname === "/"`);
  await press("C-c n a");
  await until(`location.pathname === "/notes"`);
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "Cache eviction",
  );
  expect(await place()).toEqual(before);
});

test("a link to a place opens the file at its heading", async () => {
  await load(
    new URL(
      `/notes#file=projects%2Ftidepool.org&heading=id%3Areplay-speed-a1b2c`,
      base,
    ).href,
  );
  await untilShows(
    "h:projects/tidepool.org::id:replay-speed-a1b2c",
    "Replay speed",
  );
  expect(await rows()).toContain("f:projects/alpha.org");
});

test("a narrow window shows the tree or the document, and RET, a tap, and ◀ Tree switch between them", async () => {
  await setWidth(400);
  try {
    expect(await shows(".tree")).toBe(true);
    expect(await shows(".doc")).toBe(false);
    await press("RET");
    expect(await shows(".tree")).toBe(false);
    expect(await shows(".doc")).toBe(true);
    await js(`document.querySelector(".to-tree").click()`);
    expect(await shows(".tree")).toBe(true);
    expect(await shows(".doc")).toBe(false);
    // A tap on a heading goes into the document there.
    await js(
      `document.querySelector('#rows .row[data-key="h:projects/tidepool.org::*Cache eviction"]').click()`,
    );
    expect(await shows(".doc")).toBe(true);
    await untilShows(
      "h:projects/tidepool.org::*Cache eviction",
      "Cache eviction",
    );
    await press("u");
    expect(await shows(".tree")).toBe(true);
    // A tap on the file's name in the mode line goes into the document.
    await js(`document.querySelector("#file").click()`);
    expect(await shows(".doc")).toBe(true);
  } finally {
    await setWidth(1400);
  }
});

test("the palette opens the old notes page", async () => {
  await press("M-x");
  await type("old notes page");
  await press("RET");
  await until(`location.pathname === "/old-notes"`);
});

// ---------------------------------------------------------------------------
// The rendered document

const JOURNAL = `#+TITLE: Journal

Some words before the first heading.
* TODO Kiln timer                                                      :kiln:
:PROPERTIES:
:ID:       kiln-timer-x1y2z
:AMA_SOURCE: ama:local:work#52040.0.mx7l3b2c
:AMA_FROM: reply at 14:12 · work
:END:
The timer counts down from the firing's start.
- [ ] Read the clock
- [X] Wire the relay
** The relay
It clicks.
* Links
See [[id:replay-speed-a1b2c][the replay note]], [[file:projects/tidepool.org::*Cache eviction][the cache]], [[*Kiln timer][the timer]], [[https://example.com/kiln][a site]], [[ama:local:work][the agent]], [[ama:note:old-note][an old note]], and [[elisp:(beep)][a command]].
* Plain heading
Without an ID.
${filler(40)}
`;

const disk = (path: string) => Bun.file(join(FOLDER, path)).text();
/** The place of `part` in the file on disk, plus `plus`. */
const sourceAt = async (path: string, part: string, plus = 0) => {
  const at = (await disk(path)).indexOf(part);
  if (at < 0) throw new Error(`${path} holds no ${part}`);
  return at + plus;
};

/** The cursor's place in the source, which the piece that holds it names. */
const cursor = () =>
  js<number | null>(`(() => {
    const s = getSelection();
    const piece = s.focusNode?.parentElement?.closest("#doc [data-s]");
    return piece && s.focusNode.nodeType === 3 ? Number(piece.dataset.s) + s.focusOffset : null;
  })()`);
const untilCursor = async (pos: number) =>
  waitFor(async () => (await cursor()) === pos, `the cursor at ${pos}`);

/** Puts the cursor into the text of the piece that holds `part`, `offset` characters in. */
const putCursor = (part: string, offset = 0) =>
  js(`(() => {
    const piece = [...document.querySelectorAll("#doc [data-s]")].find((p) => p.textContent.includes(${JSON.stringify(part)}));
    const node = piece.firstChild;
    getSelection().collapse(node, node.data.indexOf(${JSON.stringify(part)}) + ${offset});
  })()`);

const echoText = () =>
  js<string>(`document.querySelector("#echo").textContent`);
const section = (key: string) =>
  `document.querySelector('#doc .org-section[data-key=${JSON.stringify(key)}]')`;

const KILN = "h:journal.org::id:kiln-timer-x1y2z";
const LINKS = "h:journal.org::*Links";

/** Opens the journal in the document, at `heading`, with the document's keys. */
async function openJournal(heading: string) {
  await load(
    new URL(
      `/notes#${new URLSearchParams({ file: "journal.org", heading })}`,
      base,
    ).href,
  );
  await until(`!!${section(KILN)}`);
  await press("RET");
  await until(
    `document.querySelector(".notes-page").classList.contains("in-document")`,
  );
}

test("the document shows the file rendered: its title, headings, tags, tie, tasks, and links", async () => {
  await Bun.write(join(FOLDER, "journal.org"), JOURNAL);
  await openJournal("id:kiln-timer-x1y2z");
  await untilShows(KILN, "TODOKiln timer");
  expect(await text("#doc h1.org-title")).toBe("Journal");
  expect(
    await js<string>(
      `getComputedStyle(${section(KILN)}.querySelector(".org-tie"), "::before").content`,
    ),
  ).toBe('"↗ reply at 14:12 · work"');
  expect(
    await js<string[]>(
      `[...${section(KILN)}.querySelectorAll(".org-box")].map((b) => b.dataset.box)`,
    ),
  ).toEqual([" ", "X"]);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#doc a.org-link")].map((a) => a.dataset.kind)`,
    ),
  ).toEqual(["note", "file", "other", "url", "agent", "note", "url"]);
  // The selected heading is marked, and the window's address names it.
  expect(
    await js<boolean>(`${section(KILN)}.classList.contains("current")`),
  ).toBe(true);
  expect(await place()).toEqual({
    file: "journal.org",
    heading: "id:kiln-timer-x1y2z",
  });
});

test("the cursor moves through the text, its place names the source, and the tree follows its heading", async () => {
  // Into the document at a heading: the cursor at its line's start.
  await untilCursor(await sourceAt("journal.org", "TODO Kiln timer"));
  // Past the tie, which is no line of text, into the text.
  await press("C-n C-a");
  await untilCursor(await sourceAt("journal.org", "The timer counts"));
  await press("C-e");
  await untilCursor(
    await sourceAt(
      "journal.org",
      "The timer counts down from the firing's start.",
      46,
    ),
  );
  await press("<down>");
  await untilCursor(await sourceAt("journal.org", "Read the clock", 14));
  await press("C-a M-f");
  await untilCursor(await sourceAt("journal.org", "Read the clock", 4));
  // Into the child heading: the tree selects it, and the address names it.
  await press("C-n C-n C-a");
  await waitFor(
    async () => (await selected())[0] === "h:journal.org::*The relay",
    "the tree at The relay",
  );
  expect(await place()).toEqual({
    file: "journal.org",
    heading: "*The relay",
  });
  expect(await cursor()).toBe(await sourceAt("journal.org", "The relay"));
  // Up again, and before the first heading: the file's row.
  await press("C-u 5 C-p C-a");
  await waitFor(
    async () => (await selected())[0] === "f:journal.org",
    "the tree at the file",
  );
  expect(await cursor()).toBe(
    await sourceAt("journal.org", "Some words before"),
  );
  await press("C-n");
  await waitFor(async () => (await selected())[0] === KILN, "the tree at Kiln");
});

test("TAB folds the heading at the cursor, its children, or all of it, and S-TAB cycles the file", async () => {
  const fold = () => js<string>(`${section(KILN)}.dataset.fold`);
  const showsText = () =>
    js<boolean>(
      `[...${section(KILN)}.querySelectorAll(":scope > .org-text p")].some((p) => p.checkVisibility())`,
    );
  const showsChild = () =>
    js<boolean>(
      `${section(KILN)}.querySelector(":scope > .org-section > .org-h").checkVisibility()`,
    );
  await press("TAB");
  expect(await fold()).toBe("folded");
  expect(await showsText()).toBe(false);
  expect(await showsChild()).toBe(false);
  await press("TAB");
  expect(await fold()).toBe("children");
  expect(await showsText()).toBe(false);
  expect(await showsChild()).toBe(true);
  await press("TAB");
  expect(await fold()).toBe("open");
  expect(await showsText()).toBe(true);
  // The cursor stays on the heading's line through the folds.
  expect(await cursor()).toBe(await sourceAt("journal.org", "TODO Kiln timer"));
  const cycle = () =>
    js<string>(`document.querySelector("#doc .org-file").dataset.cycle`);
  await press("S-TAB");
  expect(await cycle()).toBe("overview");
  expect(await showsChild()).toBe(false);
  await press("S-TAB");
  expect(await cycle()).toBe("contents");
  expect(await showsChild()).toBe(true);
  expect(await showsText()).toBe(false);
  await press("S-TAB");
  expect(await cycle()).toBe("all");
  expect(await showsText()).toBe(true);
});

test("n and p step through the headings in the document, and the tree follows", async () => {
  await press("n");
  await untilShows("h:journal.org::*The relay", "The relay");
  await press("n");
  await untilShows(LINKS, "Links");
  expect(await cursor()).toBe(await sourceAt("journal.org", "Links"));
  await press("C-n p");
  await untilShows(LINKS, "Links");
  await press("p p");
  await untilShows(KILN, "TODOKiln timer");
});

test("C-c C-c and a click on a box tick a task or clear it, in the file on disk", async () => {
  await putCursor("Read the clock", 3);
  await press("C-c C-c");
  await waitFor(
    async () => (await disk("journal.org")).includes("- [X] Read the clock"),
    "the tick on disk",
  );
  await until(`${section(KILN)}.querySelector(".org-box").dataset.box === "X"`);
  // The cursor keeps its character in the new text.
  expect(await cursor()).toBe(
    await sourceAt("journal.org", "Read the clock", 3),
  );
  await js(`${section(KILN)}.querySelectorAll(".org-box")[1].click()`);
  await waitFor(
    async () => (await disk("journal.org")).includes("- [ ] Wire the relay"),
    "the cleared box on disk",
  );
  await press("C-c C-c");
  await waitFor(
    async () => (await disk("journal.org")).includes("- [ ] Read the clock"),
    "the cleared tick on disk",
  );
  // A line without a task says so.
  await putCursor("The timer counts");
  await press("C-c C-c");
  expect(await echoText()).toBe("The cursor's line has no task");
});

test("a change on disk under the cursor keeps its character and its line's height", async () => {
  await putCursor("The timer counts", 4);
  const before = await cursor();
  const line = () =>
    js<number>(
      `getSelection().getRangeAt(0).getClientRects()[0].top - document.querySelector("#doc").getBoundingClientRect().top`,
    );
  const height = await line();
  const inserted = "* TODO A heading from Emacs\nIts text.\n";
  const now = await disk("journal.org");
  await Bun.write(
    join(FOLDER, "journal.org"),
    now.replace("* TODO Kiln timer", `${inserted}* TODO Kiln timer`),
  );
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("A heading from Emacs")`,
  );
  await untilCursor((before ?? 0) + inserted.length);
  expect(Math.abs((await line()) - height)).toBeLessThan(2);
  expect(await selected()).toEqual([KILN]);
  await Bun.write(join(FOLDER, "journal.org"), now);
  await until(
    `!document.querySelector("#doc .org-file").textContent.includes("A heading from Emacs")`,
  );
});

/** Selects the row of `key` in the tree by a click. */
const clickRow = (key: string) =>
  js(
    `document.querySelector('#rows .row[data-key=${JSON.stringify(key)}]').click()`,
  );

/** Follows the link with the text `label` by RET, with the cursor in it. */
async function followByKey(label: string) {
  await putCursor(label, 2);
  await press("RET");
}

/** Waits until the window's address names `file` and `heading`. */
const untilPlace = (want: Record<string, string>) =>
  waitFor(
    async () => JSON.stringify(await place()) === JSON.stringify(want),
    `the place ${JSON.stringify(want)}`,
  );

test("a note's link opens its note, also in a file not read yet, and Back and Forward step between the two", async () => {
  await openJournal("*Links");
  await untilShows(LINKS, "Links");
  await followByKey("the replay note");
  // The page asks the server which file holds the ID.
  await untilPlace({
    file: "projects/tidepool.org",
    heading: "id:replay-speed-a1b2c",
  });
  await untilShows(
    "h:projects/tidepool.org::id:replay-speed-a1b2c",
    "Replay speed",
  );
  await js("history.back()");
  await untilPlace({ file: "journal.org", heading: "*Links" });
  await untilShows(LINKS, "Links");
  await js("history.forward()");
  await untilPlace({
    file: "projects/tidepool.org",
    heading: "id:replay-speed-a1b2c",
  });
  await untilShows(
    "h:projects/tidepool.org::id:replay-speed-a1b2c",
    "Replay speed",
  );
  await js("history.back()");
  await untilShows(LINKS, "Links");
});

test("an address with a note's ID and no file shows the note's file at the note", async () => {
  await load(new URL("/notes#heading=id%3Areplay-speed-a1b2c", base).href);
  await untilPlace({
    file: "projects/tidepool.org",
    heading: "id:replay-speed-a1b2c",
  });
  await untilShows(
    "h:projects/tidepool.org::id:replay-speed-a1b2c",
    "Replay speed",
  );
  await load(new URL("/notes#heading=id%3Agone-k1l2m", base).href);
  await until(
    `document.querySelector("#doc").textContent.includes("no note has the ID gone-k1l2m")`,
  );
});

test("a link to a file of the folder, and to a heading of the same file, open there, and Back comes back", async () => {
  await openJournal("*Links");
  await untilShows(LINKS, "Links");
  // A click follows a link too.
  await js(
    `[...document.querySelectorAll("#doc a.org-link")].find((a) => a.textContent === "the cache").click()`,
  );
  await untilPlace({
    file: "projects/tidepool.org",
    heading: "*Cache eviction",
  });
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "Cache eviction",
  );
  await js("history.back()");
  await untilShows(LINKS, "Links");
  await followByKey("the timer");
  await untilPlace({ file: "journal.org", heading: "id:kiln-timer-x1y2z" });
  await untilShows(KILN, "TODOKiln timer");
  await js("history.back()");
  await untilPlace({ file: "journal.org", heading: "*Links" });
});

test("a link to another site goes to the server's opener, an agent link to the agent, an old note's link to the old notes, and another link stays", async () => {
  await untilShows(LINKS, "Links");
  await followByKey("a site");
  await waitFor(
    async () =>
      (
        await Bun.file(join(session.dir, "opened"))
          .text()
          .catch(() => "")
      ).includes("https://example.com/kiln"),
    "the site at the opener",
  );
  expect(await place()).toEqual({ file: "journal.org", heading: "*Links" });
  await followByKey("the agent");
  await until(`location.pathname === "/agents/local/work"`);
  await js("history.back()");
  await until(`location.pathname === "/notes"`);
  await untilShows(LINKS, "Links");
  if (!(await inDocument())) await press("RET");
  await followByKey("an old note");
  await until(`location.pathname === "/old-notes"`);
  await js("history.back()");
  await until(`location.pathname === "/notes"`);
  await untilShows(LINKS, "Links");
  if (!(await inDocument())) await press("RET");
  await followByKey("a command");
  expect(await echoText()).toBe(
    "The notes page does not follow the link elisp:(beep)",
  );
});

// ---------------------------------------------------------------------------
// A heading's commands

test("x marks the heading done and open again, as the file on disk shows", async () => {
  await openJournal("id:kiln-timer-x1y2z");
  await untilShows(KILN, "TODOKiln timer");
  const before = await disk("journal.org");
  await press("x");
  await waitFor(
    async () =>
      /\* DONE Kiln timer.*\nCLOSED: \[/.test(await disk("journal.org")),
    "DONE on disk",
  );
  await until(
    `${section(KILN)}.querySelector(".org-todo").textContent === "DONE"`,
  );
  await press("C-c C-t");
  await waitFor(
    async () => (await disk("journal.org")) === before,
    "TODO again on disk",
  );
});

test("l edits the heading's tags in the label picker", async () => {
  await press("l");
  await until(`!!document.querySelector("#palette[open]")`);
  await type("relay");
  await press("RET");
  await waitFor(
    async () => (await disk("journal.org")).includes(":kiln:relay:\n"),
    "the new tag on disk",
  );
  await press("ESC");
  await until(`!document.querySelector("#palette[open]")`);
});

test("w l copies the heading's link, and writes an ID into a heading without one first", async () => {
  await press("w l");
  await untilClipboard("[Kiln timer](ama:note:kiln-timer-x1y2z)");
  await press("u");
  // The tree's row of a heading without an ID.
  await until(
    `!!document.querySelector('#rows .row[data-key="h:journal.org::*Plain heading"]')`,
  );
  await js(
    `document.querySelector('#rows .row[data-key="h:journal.org::*Plain heading"]').click()`,
  );
  await waitFor(
    async () => (await selected())[0] === "h:journal.org::*Plain heading",
    "the plain heading's row",
  );
  await press("w l");
  await waitFor(
    async () =>
      /\* Plain heading\n:PROPERTIES:\n:ID: {7}plain-heading-[a-z0-9]+\n:END:\n/.test(
        await disk("journal.org"),
      ),
    "the new ID on disk",
  );
  const id = /:ID: {7}(plain-heading-[a-z0-9]+)/.exec(
    await disk("journal.org"),
  )?.[1];
  await untilClipboard(`[Plain heading](ama:note:${id})`);
});

test("C-u C-c ' opens the file in Emacs at the cursor's line, and the tree's heading's line", async () => {
  await openJournal("id:kiln-timer-x1y2z");
  await putCursor("Read the clock");
  await press("C-u C-c '");
  const file = join(FOLDER, "journal.org");
  const line =
    (await disk("journal.org"))
      .split("\n")
      .findIndex((l) => l.includes("Read the clock")) + 1;
  await waitFor(
    async () =>
      (await Bun.file(EMACS)
        .text()
        .catch(() => "")) === `+${line}\n${file}\n`,
    "Emacs at the cursor's line",
  );
  await press("u C-u C-c '");
  const heading =
    (await disk("journal.org"))
      .split("\n")
      .findIndex((l) => l.startsWith("* TODO Kiln timer")) + 1;
  await waitFor(
    async () =>
      (
        await Bun.file(EMACS)
          .text()
          .catch(() => "")
      ).endsWith(`+${heading}\n${file}\n`),
    "Emacs at the heading's line",
  );
  await press("RET");
});

test("M-. goes to the block that the tie names, and Back comes back", async () => {
  await untilShows(KILN, "TODOKiln timer");
  await press("M-.");
  await until(`location.pathname === "/agents/local/work"`);
  await js("history.back()");
  await until(`location.pathname === "/notes"`);
  await untilShows(KILN, "TODOKiln timer");
});

test("the ⋯ menu lists the heading's commands, and runs them", async () => {
  await js(
    `${section(KILN)}.querySelector(":scope > .org-h .org-actions").click()`,
  );
  await until(`!!document.querySelector(".menu:popover-open")`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".menu:popover-open button")].map((b) => b.textContent)`,
    ),
  ).toEqual([
    "Donex",
    "Tags…l",
    "Delete…k",
    "Go to its blockM-.",
    "Copy its linkw l",
    "Open in EmacsC-u C-c '",
  ]);
  await js(
    `[...document.querySelectorAll(".menu:popover-open button")].find((b) => b.textContent.startsWith("Done")).click()`,
  );
  await waitFor(
    async () => (await disk("journal.org")).includes("* DONE Kiln timer"),
    "DONE on disk",
  );
});

test("k moves the heading into trash.org after the dialog's question, and n keeps it", async () => {
  await clickRow(LINKS);
  await untilShows(LINKS, "Links");
  await press("k");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  expect(await text("dialog.confirm[open] .close-work")).toBe("Links");
  await press("n");
  await until(`!document.querySelector("dialog.confirm[open]")`);
  expect(await disk("journal.org")).toContain("* Links\n");
  await press("C-c C-d");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  await press("y");
  await waitFor(
    async () => !(await disk("journal.org")).includes("* Links\n"),
    "the heading gone from its file",
  );
  expect(await disk("trash.org")).toMatch(
    /^\* Links\n:PROPERTIES:\n:AMA_DELETED_FROM: journal.org \[/,
  );
  await until(`!${section(LINKS)}`);
});

test("a change that fails shows its message, and the document shows the file as it is", async () => {
  // The plain heading, which w l gave an ID.
  const now = await disk("journal.org");
  const id = /:ID: {7}(plain-heading-[a-z0-9]+)/.exec(now)?.[1];
  const plain = `h:journal.org::id:${id}`;
  await clickRow(plain);
  await untilShows(plain, "Plain heading");
  // Two headings with one ID, as a failed move leaves them (O18).
  await Bun.write(
    join(FOLDER, "journal.org"),
    `${now}* Plain copy\n:PROPERTIES:\n:ID:       ${id}\n:END:\n`,
  );
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("Plain copy")`,
  );
  expect(await selected()).toEqual([plain]);
  await press("x");
  await until(
    `document.querySelector("#notice").textContent.includes("2 headings have the ID ${id}")`,
  );
  expect(await disk("journal.org")).not.toContain("* DONE Plain heading");
});

// ---------------------------------------------------------------------------
// A long file

const LONG_COUNT = 1500;
/** Section k's text: lines of words, more in some sections than in others. */
const longText = (k: number) =>
  Array.from(
    { length: 4 + ((k * 7) % 31) },
    (_, n) =>
      `Line ${n + 1} of section ${k}, with enough words to make it a long line of prose.`,
  ).join("\n");
const LONG = `#+TITLE: Long\n\n${Array.from(
  { length: LONG_COUNT },
  (_, k) => `* Section ${k + 1}\n${longText(k + 1)}\n`,
).join("")}`;
const longKey = (n: number) => `h:long.org::*Section ${n}`;
/** Whether the cursor's line is inside the document's box. */
const cursorInView = () =>
  js<boolean>(`(() => {
    const line = document.querySelector("#doc .point").getBoundingClientRect();
    const doc = document.querySelector("#doc").getBoundingClientRect();
    return line.height > 0 && line.top >= doc.top && line.bottom <= doc.bottom;
  })()`);
/** The top of the cursor's line in the document's content, as point.ts draws it there. */
const cursorY = () =>
  js<number>(`parseFloat(document.querySelector("#doc .point").style.top)`);

/** Loads the long file at Section 1, with the document's keys and the cursor on its line. Returns the time until it showed. */
async function openLong() {
  const asked = Date.now();
  await load(
    new URL(
      `/notes#${new URLSearchParams({ file: "long.org", heading: "*Section 1" })}`,
      base,
    ).href,
  );
  await waitFor(() => js<boolean>(`!!${section(longKey(1))}`), "the long file");
  const took = Date.now() - asked;
  await untilShows(longKey(1), "Section 1");
  await press("RET");
  await untilCursor(await sourceAt("long.org", "Section 1\n"));
  return took;
}

test("a long file of about 2 MB shows", async () => {
  expect(LONG.length).toBeGreaterThan(1_900_000);
  await load(new URL("/notes", base).href);
  await Bun.write(join(FOLDER, "long.org"), LONG);
  // The tree lists the new file before the page loads at it.
  await until(`!!document.querySelector('#rows .row[data-key="f:long.org"]')`);
  console.log(`The long file showed ${await openLong()} ms after the load.`);
});

test("the cursor moves line by line through the long file, one key at a time and with a count", async () => {
  const steps: number[] = [];
  let y = await cursorY();
  for (let k = 0; k < 150; k++) {
    await press("C-n");
    const next = await cursorY();
    steps.push(Math.round(next - y));
    y = next;
  }
  // Each step goes one line down: a line of text, or to a heading's line.
  expect(steps.filter((step) => step < 15 || step > 70)).toEqual([]);
  const end = await cursor();
  const key = (await selected())[0];
  expect(await cursorInView()).toBe(true);
  // The same moves in one go, from a new load, end at the same place.
  await openLong();
  const asked = Date.now();
  await press("C-u 1 5 0 C-n");
  console.log(`C-u 150 C-n took ${Date.now() - asked} ms.`);
  await untilCursor(end ?? -1);
  expect((await selected())[0]).toBe(key);
  expect(await cursorInView()).toBe(true);
  // A search far down puts the cursor at its match, which shows.
  await press("C-s");
  await type("Line 3 of section 900,");
  await press("RET");
  await untilCursor(await sourceAt("long.org", "Line 3 of section 900,", 22));
  expect(await cursorInView()).toBe(true);
  await waitFor(
    async () => (await selected())[0] === longKey(900),
    "the tree at Section 900",
  );
});

test("a jump to a heading far down lands on it", async () => {
  for (const n of [1400, 37, LONG_COUNT, 700]) {
    const asked = Date.now();
    await load(
      new URL(
        `/notes#${new URLSearchParams({ file: "long.org", heading: `*Section ${n}` })}`,
        base,
      ).href,
    );
    await untilShows(longKey(n), `Section ${n}`);
    console.log(`Section ${n} showed ${Date.now() - asked} ms after the load.`);
  }
});

test("the scrollbar stays steady while the document scrolls", async () => {
  const step = () =>
    js<{ top: number; height: number; client: number }>(`(() => {
      const doc = document.querySelector("#doc");
      return { top: doc.scrollTop, height: doc.scrollHeight, client: doc.clientHeight };
    })()`);
  await js(`document.querySelector("#doc").scrollTop = 0`);
  const seen: { top: number; height: number; client: number }[] = [];
  for (let k = 0; k < 40; k++) {
    await js(
      `document.querySelector("#doc").scrollBy(0, document.querySelector("#doc").clientHeight * 0.9)`,
    );
    await js(
      "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))",
    );
    seen.push(await step());
  }
  const heights = seen.map((s) => s.height);
  const spread =
    (Math.max(...heights) - Math.min(...heights)) / Math.min(...heights);
  expect(spread).toBeLessThan(0.02);
  // The thumb moves down at each step, by about the same amount.
  const thumb = seen.map((s) => s.top / (s.height - s.client));
  for (let k = 1; k < thumb.length; k++)
    expect(thumb[k]).toBeGreaterThan(thumb[k - 1] ?? 1);
});

test("a change of the long file on disk below the window shows, and the window keeps its scroll", async () => {
  const scroll = () => js<number>(`document.querySelector("#doc").scrollTop`);
  const before = await scroll();
  const asked = Date.now();
  await Bun.write(
    join(FOLDER, "long.org"),
    LONG.replace("Line 1 of section 700,", "Line 1 of section 700 changed,"),
  );
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("section 700 changed")`,
  );
  console.log(`The change showed ${Date.now() - asked} ms after the write.`);
  expect(await scroll()).toBe(before);
});
