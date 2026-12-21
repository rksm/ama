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
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  cdp,
  FITS,
  js,
  load,
  press,
  prevented,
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
See [[id:replay-speed-a1b2c][the replay note]], [[file:projects/tidepool.org::*Cache eviction][the cache]], [[*Kiln timer][the timer]], [[https://example.com/kiln][a site]], [[ama:local:work][the agent]], [[ama:note:kiln-timer-x1y2z][a note link]], and [[elisp:(beep)][a command]].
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

test("the tree hides the headings that the document's folds hide, and TAB and S-TAB in the tree fold the document", async () => {
  const RELAY = "h:journal.org::*The relay";
  const fold = () => js<string>(`${section(KILN)}.dataset.fold`);
  const cycle = () =>
    js<string>(`document.querySelector("#doc .org-file").dataset.cycle`);
  const hasRelay = async (on: boolean) =>
    waitFor(
      async () => (await rows()).includes(RELAY) === on,
      `the relay's row ${on ? "shown" : "hidden"}`,
    );
  // In the document: TAB folds Kiln, and its child's row goes.
  await press("TAB");
  await hasRelay(false);
  await press("TAB");
  await hasRelay(true);
  await press("TAB");
  expect(await fold()).toBe("open");
  // In the tree, on the relay's row: S-TAB's Overview hides the row, and
  // the selection goes to Kiln, which holds it.
  await press("u");
  await waitFor(async () => (await selected())[0] === KILN, "the tree at Kiln");
  await press("n");
  await waitFor(async () => (await selected())[0] === RELAY, "the relay");
  await press("S-TAB");
  expect(await cycle()).toBe("overview");
  await hasRelay(false);
  await waitFor(async () => (await selected())[0] === KILN, "back at Kiln");
  await press("S-TAB");
  expect(await cycle()).toBe("contents");
  await hasRelay(true);
  await press("S-TAB");
  expect(await cycle()).toBe("all");
  // TAB on Kiln's row folds it in the document, as there.
  await press("TAB");
  expect(await fold()).toBe("folded");
  await hasRelay(false);
  await press("TAB");
  expect(await fold()).toBe("children");
  await hasRelay(true);
  await press("TAB");
  expect(await fold()).toBe("open");
  await press("RET");
  await until(
    `document.querySelector(".notes-page").classList.contains("in-document")`,
  );
});

/** Waits until the tree selects the row `key`, as a move in the document makes it, wherever the document scrolled. */
const untilRow = (key: string) =>
  until(
    `document.querySelector("#rows .row.selected")?.dataset.key === ${JSON.stringify(key)}`,
  );

test("n and p step through the headings in the document, and the tree follows", async () => {
  await press("n");
  await untilRow("h:journal.org::*The relay");
  await press("n");
  await untilRow(LINKS);
  expect(await cursor()).toBe(await sourceAt("journal.org", "Links"));
  await press("C-n p");
  await untilRow(LINKS);
  expect(await cursor()).toBe(await sourceAt("journal.org", "Links"));
  await press("p p");
  await untilRow(KILN);
  expect(await cursor()).toBe(await sourceAt("journal.org", "TODO Kiln timer"));
});

test("org's moves go between the headings in the document: C-c C-f and C-c C-b at the same level, C-c C-u up, and C-c C-n and C-c C-p past folds, without a scroll while the heading shows, and C-l recenters", async () => {
  const RELAY = "h:journal.org::*The relay";
  const PLAIN = "h:journal.org::*Plain heading";
  await untilRow(KILN);
  // The headings of the journal show at once, so no move scrolls.
  const scroll = await docScroll();
  await press("C-c C-f");
  await untilRow(LINKS);
  await press("C-c C-f");
  await untilRow(PLAIN);
  await press("C-c C-f");
  expect(await echoText()).toBe("No heading there");
  await press("C-u 2 C-c C-b");
  await untilRow(KILN);
  expect(await cursor()).toBe(await sourceAt("journal.org", "TODO Kiln timer"));
  await press("C-c C-n");
  await untilRow(RELAY);
  // C-c C-p from inside a heading's text goes to its line first.
  await putCursor("It clicks", 3);
  await press("C-c C-p");
  await untilRow(RELAY);
  expect(await cursor()).toBe(await sourceAt("journal.org", "The relay"));
  await press("C-c C-u");
  await untilRow(KILN);
  await press("C-c C-u");
  expect(await echoText()).toBe("No parent heading");
  // A folded Kiln timer hides the relay, and C-c C-n passes it by.
  await press("TAB");
  await press("C-c C-n");
  await untilRow(LINKS);
  await press("C-c C-p");
  await untilRow(KILN);
  // M-j lists the headings by their outline paths, and its pick opens the
  // fold that hides the relay.
  await press("C-c C-f");
  await untilRow(LINKS);
  await press("M-j");
  await until(`document.getElementById("palette").open`);
  expect(await paletteLabels()).toEqual([
    "Kiln timer",
    "Kiln timer / The relay",
    "Links",
    "Plain heading",
  ]);
  expect(await text("#palette-list li[aria-selected='true'] .label")).toBe(
    "Links",
  );
  await type("relay");
  await press("RET");
  await untilRow(RELAY);
  expect(await js<string>(`${section(KILN)}.dataset.fold`)).toBe("open");
  expect(await cursor()).toBe(await sourceAt("journal.org", "The relay"));
  await press("p");
  await untilRow(KILN);
  expect(await docScroll()).toBe(scroll);
  // C-l puts the cursor's line in the middle of the document.
  await press("C-c C-f");
  await untilRow(LINKS);
  await press("C-l");
  await waitFor(async () => {
    const top = await placeShown(LINKS);
    const height = await js<number>(
      `document.querySelector("#doc").clientHeight`,
    );
    return top !== null && Math.abs(top.y + 12 - height / 2) < 25;
  }, "Links in the middle");
  // Back to Kiln at the top, where the next test starts.
  await press("C-c C-b");
  await untilRow(KILN);
  await js(`document.querySelector("#doc").scrollTop = 0`);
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

test("a link to another site goes to the server's opener, an agent link to the agent, a note link to its note, and another link stays", async () => {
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
  await followByKey("a note link");
  await untilPlace({ file: "journal.org", heading: "id:kiln-timer-x1y2z" });
  await untilShows(KILN, "TODOKiln timer");
  await js("history.back()");
  await untilPlace({ file: "journal.org", heading: "*Links" });
  await untilShows(LINKS, "Links");
  if (!(await inDocument())) await press("RET");
  await followByKey("a command");
  expect(await echoText()).toBe(
    "The notes page does not follow the link elisp:(beep)",
  );
});

test("a log link opens the log's buffer at its address, and Back comes back to the note", async () => {
  const path = join(FOLDER, "logs.org");
  const key = "h:logs.org::*Runner logs";
  await Bun.write(
    path,
    "#+TITLE: Logs\n\n* Runner logs\nSee [[ama:log:runner:local:alpha?source=unit][the unit log]].\n",
  );
  try {
    // The tree lists the new file before the page loads at it.
    await waitFor(async () => {
      const res = await fetch(new URL("api/org/tree", base));
      const tree = (await res.json()) as { files: { path: string }[] };
      return tree.files.some((f) => f.path === "logs.org");
    }, "logs.org in the tree");
    await load(
      new URL(
        `/notes#${new URLSearchParams({ file: "logs.org", heading: "*Runner logs" })}`,
        base,
      ).href,
    );
    await untilShows(key, "Runner logs");
    await press("RET");
    await until(
      `document.querySelector(".notes-page").classList.contains("in-document")`,
    );
    await followByKey("the unit log");
    await until(`location.pathname === "/status/log/runner/local/alpha"`);
    expect(await js<string>("location.search")).toBe("?source=unit");
    await until(
      `document.querySelector('.status-log-page .log-tab[data-source="unit"]')?.getAttribute("aria-selected") === "true"`,
    );
    await js("history.back()");
    await untilPlace({ file: "logs.org", heading: "*Runner logs" });
    await untilShows(key, "Runner logs");
  } finally {
    rmSync(path, { force: true });
  }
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

test("l takes off an org tag with uppercase letters, and puts a new one on as written", async () => {
  await Bun.write(
    join(FOLDER, "journal.org"),
    (await disk("journal.org")).replace(
      ":kiln:relay:\n",
      ":kiln:relay:URGENT:\n",
    ),
  );
  // A tag is a mark, whose text is its data-mark.
  await until(
    `!!${section(KILN)}.querySelector('.org-tag[data-mark="URGENT"]')`,
  );
  await press("l");
  await until(`!!document.querySelector("#palette[open]")`);
  await type("URGENT");
  await press("RET");
  await waitFor(
    async () => (await disk("journal.org")).includes(":kiln:relay:\n"),
    "URGENT off on disk",
  );
  // The picker stays open with the typed text.
  await press("C-a C-k");
  await type("Later");
  await press("RET");
  await waitFor(
    async () => (await disk("journal.org")).includes(":kiln:relay:Later:\n"),
    "Later on disk",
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
    "Move…C-c C-w",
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
  await press("k");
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

/** The labels of the palette's entries. */
const paletteLabels = () =>
  js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
  );
const selectedRow = () =>
  js<string>(
    `document.querySelector("#rows .row.selected")?.dataset.key ?? ""`,
  );

test("C-c C-w lists the files and their headings, and moves the heading under one, or to a file's end", async () => {
  await openJournal("id:kiln-timer-x1y2z");
  await waitFor(async () => (await selectedRow()) === KILN, "the kiln timer");
  await press("C-c C-w");
  await until(`document.getElementById("palette").open`);
  const labels = await paletteLabels();
  expect(labels).toEqual(
    expect.arrayContaining([
      "inbox.org",
      "Ideas / A kiln timer",
      "projects/tidepool.org",
      "Cache eviction",
      "journal.org",
      "Plain heading",
    ]),
  );
  // The heading and its subtree are no place for it.
  expect(labels).not.toContain("Kiln timer");
  expect(labels).not.toContain("Kiln timer / The relay");
  // Under a heading without an ID: the first Cache eviction.
  await type("tidepool cache");
  await press("RET");
  await waitFor(async () => {
    const tide = await disk("projects/tidepool.org");
    const at = tide.indexOf("** DONE Kiln timer");
    return (
      at > tide.indexOf("Evict on the write path.") &&
      at < tide.indexOf("The second heading of that title.") &&
      tide.includes("*** The relay\nIt clicks.") &&
      !(await disk("journal.org")).includes("Kiln timer")
    );
  }, "the heading under Cache eviction");
  expect(await echoText()).toBe(
    "Moved Kiln timer to projects/tidepool.org / Cache eviction",
  );
  // To a file's end, as a top heading, from the tree.
  await load(new URL("/notes#heading=id:kiln-timer-x1y2z", base).href);
  await waitFor(
    async () =>
      (await selectedRow()) === "h:projects/tidepool.org::id:kiln-timer-x1y2z",
    "the moved heading in the tree",
  );
  await press("C-c C-w");
  await until(`document.getElementById("palette").open`);
  await type("inbox.org");
  await press("RET");
  await waitFor(async () => {
    const inbox = await disk("inbox.org");
    return (
      /\n\* DONE Kiln timer.*\n[\s\S]*\n\*\* The relay\nIt clicks\.\n$/.test(
        inbox,
      ) && !(await disk("projects/tidepool.org")).includes("Kiln timer")
    );
  }, "the heading at the end of inbox.org");
});

/** The value of a chip of the tree's filters. */
const chip = (name: string) => text(`[data-chip="${name}"] [data-value]`);
const foundLine = () =>
  js<string>(
    `(() => { const f = document.querySelector("#found"); return f.hidden ? "" : f.textContent; })()`,
  );

test("/ narrows the tree to the headings whose title or text matches, from three characters on, in all files", async () => {
  await load(new URL("/notes", base).href);
  await until(`document.querySelectorAll("#rows .row").length > 3`);
  const all = await rows();
  await press("/");
  await until(`document.activeElement?.id === "q"`);
  await type("ki");
  await waitFor(
    async () => (await foundLine()) === "Type 3 characters or more to search",
    "the hint",
  );
  expect(await rows()).toEqual(all);
  await type("ln");
  await waitFor(
    async () => (await foundLine()) === "3 headings in 2 files",
    "the matches",
  );
  // The titles, and the text of the deleted Links, which names the timer.
  expect(await rows()).toEqual([
    "f:inbox.org",
    "h:inbox.org::*A kiln timer",
    "h:inbox.org::id:kiln-timer-x1y2z",
    "f:trash.org",
    "h:trash.org::*Links",
  ]);
  expect(await js<string>("location.search")).toBe("?search=kiln");
  // RET gives the tree the keys, whose rows open their place.
  await press("RET");
  await until(`document.activeElement?.id !== "q"`);
  await press("M-< n n");
  await untilShows("h:inbox.org::id:kiln-timer-x1y2z", "DONEKiln timer");
});

test("t d and t l filter the tree by state and by tag, with their chips, and the window keeps the filters", async () => {
  expect(await chip("state")).toBe("all");
  expect(await chip("tag")).toBe("any");
  await press("t d");
  await until(`document.getElementById("palette").open`);
  await type("done");
  await press("RET");
  await waitFor(async () => (await chip("state")) === "done", "the state chip");
  await waitFor(
    async () =>
      String(await rows()) ===
      String(["f:inbox.org", "h:inbox.org::id:kiln-timer-x1y2z"]),
    "the done heading",
  );
  await press("t l");
  await until(`document.getElementById("palette").open`);
  expect(await paletteLabels()).toEqual(
    expect.arrayContaining(["Any tag", "idea", "kiln"]),
  );
  await type("idea");
  await press("RET");
  await waitFor(async () => (await chip("tag")) === "idea", "the tag chip");
  await until(
    `document.querySelector("#rows .empty")?.textContent === "No heading matches the filters."`,
  );
  // The chip's menu: all states again, so the idea that inherits its tag shows.
  await js(`document.querySelector('[data-chip="state"] > button').click()`);
  await until(`!!document.querySelector(".menu:popover-open")`);
  await js(
    `[...document.querySelectorAll(".menu:popover-open button")].find((b) => b.textContent.startsWith("All")).click()`,
  );
  await waitFor(
    async () =>
      String(await rows()) ===
      String(["f:inbox.org", "h:inbox.org::*A kiln timer"]),
    "the idea",
  );
  // A reload keeps the filters, which the address holds.
  const params = () =>
    js<string[][]>("[...new URLSearchParams(location.search)]");
  expect(await params()).toEqual([
    ["search", "kiln"],
    ["tag", "idea"],
  ]);
  await load(await js<string>("location.href"));
  await waitFor(
    async () =>
      String(await rows()) ===
      String(["f:inbox.org", "h:inbox.org::*A kiln timer"]),
    "the filters after the reload",
  );
  expect(await chip("tag")).toBe("idea");
  expect(await js<string>(`document.querySelector("#q").value`)).toBe("kiln");
});

test("a search that finds more than the route's cap says so over the tree", async () => {
  const many = join(FOLDER, "many.org");
  await Bun.write(
    many,
    Array.from({ length: 520 }, (_, i) => `* Step ${i}\n`).join(""),
  );
  await load(new URL("/notes?search=step", base).href);
  await waitFor(
    async () =>
      (await foundLine()) ===
      "The first 500 of 520 headings that match: narrow the search",
    "the cap's line",
  );
  rmSync(many, { force: true });
});

// ---------------------------------------------------------------------------
// The edit of the document's org source

const EDIT = `#+TITLE: Edit

Words before the first heading.
* Preface
${filler(50)}
* TODO Kiln log                                                        :kiln:
The kiln reached its cone at noon, and cooled overnight.
- [ ] Note the cone
| cone | time  |
|------+-------|
|    6 | 12:00 |
#+begin_src sh
kiln --log
#+end_src
#+begin_quote
Slow cooling keeps the glaze.
#+end_quote
** The relay
It clicks twice.
* Glaze tests
${filler(80)}
* Last heading
The end of the file.
`;
const FIELD = `document.querySelector(".edit textarea")`;
const editing = () => js<boolean>(`!!${FIELD}`);
const untilEditing = (on: boolean) =>
  until(
    `${on ? "!!" : "!"}${FIELD} && !document.querySelector("dialog.confirm[open]")`,
  );
/** The edit's text and its cursor. */
const fieldValue = () => js<string>(`${FIELD}.value`);
const fieldCursor = () => js<number>(`${FIELD}.selectionStart`);
const modeLine = () =>
  js<string>(
    `(() => { const s = document.querySelector("#editing"); return s.checkVisibility() ? s.textContent : ""; })()`,
  );
/** The top of the document's cursor's character, from the document's top. */
const docTop = () =>
  js<number>(`(() => {
    const s = getSelection();
    const r = document.createRange();
    r.setStart(s.focusNode, s.focusOffset);
    r.setEnd(s.focusNode, Math.min(s.focusOffset + 1, s.focusNode.length));
    return r.getClientRects()[0].top - document.querySelector("#doc").getBoundingClientRect().top;
  })()`);
/** The top of the edit's cursor's character in its copy, from the document's top. */
const fieldTop = () =>
  js<number>(`(() => {
    const f = ${FIELD};
    const rows = [...document.querySelectorAll(".edit .overtype-preview .org-group > div")];
    const at = f.selectionStart;
    const before = f.value.slice(0, at);
    const row = rows[before.split("\\n").length - 1];
    const top = document.querySelector("#doc").getBoundingClientRect().top;
    let c = at - (before.lastIndexOf("\\n") + 1);
    const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (c < n.data.length) {
        const r = document.createRange();
        r.setStart(n, c);
        r.setEnd(n, c + 1);
        return r.getBoundingClientRect().top - top;
      }
      c -= n.data.length;
    }
    return row.getBoundingClientRect().top - top;
  })()`);
const docScroll = () => js<number>(`document.querySelector("#doc").scrollTop`);
/** Inserts text at the edit's cursor, as typing does, also characters that press() does not know. */
const insert = (text: string) =>
  js(`document.execCommand("insertText", false, ${JSON.stringify(text)})`);
/** Puts the document's cursor `offset` characters into `part`, with its line in the middle of the window. */
async function placeCursor(part: string, offset = 0) {
  await putCursor(part, offset);
  await js(
    `getSelection().focusNode.parentElement.scrollIntoView({ block: "center" })`,
  );
}
const EDIT_KEY = "h:edit.org::*Kiln log";

/** Opens edit.org in the document at the Kiln log, with the document's keys. */
async function openEdit() {
  await load(
    new URL(
      `/notes#${new URLSearchParams({ file: "edit.org", heading: "*Kiln log" })}`,
      base,
    ).href,
  );
  await until(`!!${section(EDIT_KEY)}`);
  await press("RET");
  await until(
    `document.querySelector(".notes-page").classList.contains("in-document")`,
  );
}

test("e switches to the org source with the cursor on its character and its line at its height, and ESC comes back as it was", async () => {
  await Bun.write(join(FOLDER, "edit.org"), EDIT);
  await openEdit();
  const places: [string, number][] = [
    ["Kiln log", 2],
    ["cone at noon", 3],
    ["Note the cone", 5],
    ["12:00", 1],
    ["kiln --log", 4],
    ["Slow cooling", 2],
    ["It clicks", 3],
    ["Line 40 of the notes.", 6],
  ];
  for (const [part, offset] of places) {
    await placeCursor(part, offset);
    const pos = await cursor();
    const y = await docTop();
    const scroll = await docScroll();
    await press("e");
    await untilEditing(true);
    expect(await modeLine()).toBe("Editing");
    expect(await fieldCursor()).toBe(pos as number);
    expect(
      (await fieldValue()).slice(pos as number).startsWith(part.slice(offset)),
    ).toBe(true);
    expect(Math.abs((await fieldTop()) - y)).toBeLessThan(4);
    await press("ESC");
    await untilEditing(false);
    expect(await modeLine()).toBe("");
    expect(await cursor()).toBe(pos);
    expect(Math.abs((await docScroll()) - scroll)).toBeLessThan(2);
  }
  // C-c ' goes into the edit too, and in the edit it accepts: with no
  // change, the document comes back at the edit's cursor, moved there.
  await placeCursor("cone at noon", 3);
  await press("C-c '");
  await untilEditing(true);
  await press("C-n C-e C-b");
  const moved = await fieldCursor();
  expect(
    (await fieldValue()).slice(0, moved).endsWith("- [ ] Note the con"),
  ).toBe(true);
  const y = await fieldTop();
  await press("C-c '");
  await untilEditing(false);
  expect(await echoText()).toBe("Nothing changed");
  await untilCursor(moved);
  expect(Math.abs((await docTop()) - y)).toBeLessThan(4);
});

test("C-c C-c writes the edit, the mode line marks the changed text, and the document shows the file at the edit's cursor", async () => {
  await placeCursor("It clicks twice.", 16);
  await press("e");
  await untilEditing(true);
  await type(" Then it stops");
  expect(await modeLine()).toBe("Editing *");
  const at = await fieldCursor();
  const y = await fieldTop();
  await press("C-c C-c");
  await untilEditing(false);
  await waitFor(
    async () =>
      (await disk("edit.org")).includes("It clicks twice. Then it stops\n"),
    "the edit on disk",
  );
  expect(await echoText()).toBe("Wrote edit.org");
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("Then it stops")`,
  );
  await untilCursor(at);
  expect(Math.abs((await docTop()) - y)).toBeLessThan(4);
  expect(await selected()).toEqual(["h:edit.org::*The relay"]);
});

test("the outline keys change a heading's level, move its subtree, and start a heading, and one undo takes each back", async () => {
  await placeCursor("The relay", 2);
  await press("e");
  await untilEditing(true);
  const start = await fieldValue();
  await press("M-<right>");
  expect(await fieldValue()).toContain("\n*** The relay\n");
  expect((await fieldValue()).slice(await fieldCursor())).toStartWith(
    "e relay",
  );
  await press("M-<left>");
  expect(await fieldValue()).toBe(start);
  // M-↑ on Glaze tests swaps it with the Kiln log, and one undo takes it back.
  await js(
    `(() => { const f = ${FIELD}; const at = f.value.indexOf("* Glaze tests") + 2; f.setSelectionRange(at, at); })()`,
  );
  await press("M-<up>");
  const swapped = await fieldValue();
  expect(swapped.indexOf("* Glaze tests")).toBeLessThan(
    swapped.indexOf("* TODO Kiln log"),
  );
  expect(swapped.slice(await fieldCursor())).toStartWith("Glaze tests");
  await press("C-z");
  expect(await fieldValue()).toBe(start);
  const putAt = (part: string, offset: number) =>
    js(
      `(() => { const f = ${FIELD}; const at = f.value.indexOf(${JSON.stringify(part)}) + ${offset}; f.setSelectionRange(at, at); })()`,
    );
  await putAt("* Last heading", 2);
  await press("M-<down>");
  expect(await echoText()).toBe(
    "the heading has no sibling below at its level",
  );
  // Off a heading's line, M-← says so, and the page keeps the key from the browser.
  await putAt("It clicks twice", 3);
  expect(await prevented("M-<left>")).toBe(true);
  expect(await echoText()).toBe("The cursor is on no heading's line");
  // M-RET at the end of a line of text splits there, at its heading's level.
  await putAt("The end of the file.", 20);
  await press("M-RET");
  await type("Added");
  await press("C-c C-c");
  await untilEditing(false);
  await waitFor(
    async () =>
      (await disk("edit.org")).endsWith("The end of the file.\n* Added\n"),
    "the new heading on disk",
  );
  // Outside an edit and off a heading's line, the page leaves M-← to the
  // browser, as Back.
  await putCursor("The end of the file.", 3);
  expect(await prevented("M-<left>")).toBe(false);
});

test("org's moves and M-j go between the headings in the edit, and the tree follows", async () => {
  await placeCursor("It clicks twice", 3);
  await press("e");
  await untilEditing(true);
  const atLine = async () => {
    const value = await fieldValue();
    const at = await fieldCursor();
    return value.slice(at, value.indexOf("\n", at));
  };
  await press("C-c C-p");
  expect(await atLine()).toBe("** The relay");
  await press("C-c C-u");
  expect(await atLine()).toStartWith("* TODO Kiln log");
  await press("C-c C-f");
  expect(await atLine()).toBe("* Glaze tests");
  await press("C-u 2 C-c C-b");
  expect(await atLine()).toBe("* Preface");
  await press("C-c C-b");
  expect(await echoText()).toBe("No heading there");
  await press("C-u 2 C-c C-n");
  expect(await atLine()).toBe("** The relay");
  // A heading typed just now counts at once, before the pause parses it.
  // From the end of a heading's line, C-c C-p goes to the heading before.
  await press("C-e");
  await insert("\n*** Fresh");
  await press("C-c C-p");
  expect(await atLine()).toBe("** The relay");
  await press("C-c C-n");
  expect(await atLine()).toBe("*** Fresh");
  await press("C-c C-u");
  expect(await atLine()).toBe("** The relay");
  // M-j starts on the cursor's heading, and its pick puts the text cursor
  // on the heading's line, where the edit keeps the keys.
  await press("M-j");
  await until(`document.getElementById("palette").open`);
  expect(await text("#palette-list li[aria-selected='true'] .label")).toBe(
    "Kiln log / The relay",
  );
  expect(await paletteLabels()).toContain("Kiln log / The relay / Fresh");
  await type("last");
  await press("RET");
  await until(`!document.getElementById("palette").open`);
  expect(await atLine()).toBe("* Last heading");
  expect(await js<boolean>(`document.activeElement === ${FIELD}`)).toBe(true);
  await waitFor(
    async () => (await selectedRow()) === "h:edit.org::*Last heading",
    "the tree at the last heading",
  );
  await press("C-c C-k");
  await untilEditing(false);
});

test("org's TODO, priority, date, heading, and subtree keys change the edit's text as org does", async () => {
  await placeCursor("The relay", 2);
  await press("e");
  await untilEditing(true);
  const start = await fieldValue();
  const putAt = (part: string, offset = 0) =>
    js(
      `(() => { const f = ${FIELD}; const at = f.value.indexOf(${JSON.stringify(part)}) + ${offset}; f.setSelectionRange(at, at); })()`,
    );
  // S-→ gives the heading the first TODO word, and S-↑ a priority.
  await press("S-<right>");
  await press("S-<up>");
  expect(await fieldValue()).toContain("\n** TODO [#B] The relay\n");
  expect((await fieldValue()).slice(await fieldCursor())).toStartWith(
    "e relay",
  );
  // C-c C-s asks for the date in the palette, and C-u C-c C-s takes it away.
  await press("C-c C-s");
  await until(`document.getElementById("palette").open`);
  await type("2026-12-24");
  await press("RET");
  await until(`!document.getElementById("palette").open`);
  expect(await fieldValue()).toContain(
    "\n** TODO [#B] The relay\nSCHEDULED: <2026-12-24 Thu>\nIt clicks",
  );
  await press("C-u C-c C-s");
  expect(await fieldValue()).toContain("\n** TODO [#B] The relay\nIt clicks");
  // Off a heading's line, S-← selects as in any text field.
  await putAt("It clicks twice", 3);
  expect(await prevented("S-<left>")).toBe(false);
  // C-c * makes the line a child heading of the relay. Without the
  // selection, which C-c would copy.
  await putAt("It clicks twice", 3);
  await press("C-c *");
  expect(await fieldValue()).toContain("\n*** It clicks twice");
  // M-S-→ demotes Glaze tests with all under it.
  await putAt("* Glaze tests", 2);
  await press("M-S-<right>");
  expect(await fieldValue()).toContain("\n** Glaze tests\n");
  // The relay's subtree, copied, goes in before the last heading at its level.
  await putAt("[#B] The relay", 2);
  await press("C-c C-x M-w");
  expect(await echoText()).toBe("Copied the subtree");
  await putAt("* Last heading");
  await press("C-c C-x C-y");
  await waitFor(
    async () =>
      /\n\* TODO \[#B\] The relay\n\*\* It clicks twice[^\n]*\n\* Last heading\n/.test(
        await fieldValue(),
      ),
    "the pasted subtree",
  );
  await press("C-c C-k");
  await untilEditing(false);
  expect(await disk("edit.org")).toBe(start);
});

test("ESC and C-g ask before they drop a changed text, n keeps the edit, C-c C-k drops it without a question, and ESC drops a selection first", async () => {
  const before = await disk("edit.org");
  await placeCursor("Slow cooling", 4);
  const pos = await cursor();
  const scroll = await docScroll();
  await press("e");
  await untilEditing(true);
  await type("xy");
  await press("ESC");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  expect(await text("dialog.confirm[open] .close-work")).toBe("edit.org");
  await press("n");
  await until(`!document.querySelector("dialog.confirm[open]")`);
  expect(await editing()).toBe(true);
  // The edit keeps the keys, and the typing goes on.
  await type("z");
  expect(await fieldValue()).toContain("Slowxyz cooling");
  await press("C-g");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  await press("y");
  await untilEditing(false);
  expect(await echoText()).toBe("Dropped the edit");
  expect(await disk("edit.org")).toBe(before);
  // The document as it was before the edit.
  expect(await cursor()).toBe(pos);
  expect(Math.abs((await docScroll()) - scroll)).toBeLessThan(2);
  // Selected text goes first, and then ESC asks.
  await press("e");
  await untilEditing(true);
  await type("q");
  await js(`${FIELD}.setSelectionRange(10, 20)`);
  await press("ESC");
  expect(
    await js<number>(`${FIELD}.selectionEnd - ${FIELD}.selectionStart`),
  ).toBe(0);
  expect(await editing()).toBe(true);
  expect(
    await js<boolean>(`!document.querySelector("dialog.confirm[open]")`),
  ).toBe(true);
  await press("C-c C-k");
  await untilEditing(false);
  expect(await disk("edit.org")).toBe(before);
});

test("an overlap keeps the edit open with both versions marked, C-c C-c refuses while a mark is left, and accepts once they are out", async () => {
  const before = await disk("edit.org");
  await placeCursor("cone at noon", 0);
  await press("e");
  await untilEditing(true);
  await press("C-a C-k");
  await insert("The kiln reached its cone at one.");
  // The same line changes on disk, as in Emacs.
  const theirs = before.replace(
    "The kiln reached its cone at noon, and cooled overnight.",
    "The kiln reached its cone at noon, and cooled for a day.",
  );
  await Bun.write(join(FOLDER, "edit.org"), theirs);
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("cooled for a day")`,
  );
  // The edit keeps its text.
  expect(await fieldValue()).toContain("The kiln reached its cone at one.\n");
  await press("C-c C-c");
  await until(`${FIELD}.value.includes("<<<<<<< yours")`);
  expect(await editing()).toBe(true);
  expect(await disk("edit.org")).toBe(theirs);
  const value = await fieldValue();
  expect(value).toContain(
    "<<<<<<< yours\nThe kiln reached its cone at one.\n=======\nThe kiln reached its cone at noon, and cooled for a day.\n>>>>>>> the file\n",
  );
  const line = value.split("\n").indexOf("<<<<<<< yours") + 1;
  expect(await echoText()).toContain(`marks from line ${line}`);
  expect(await fieldCursor()).toBe(value.indexOf("<<<<<<< yours"));
  expect(await modeLine()).toBe("Editing *");
  // The three lines of the marks have a color of their own.
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".edit .org-conflict")].map((s) => s.textContent)`,
    ),
  ).toEqual(["<<<<<<< yours", "=======", ">>>>>>> the file"]);
  // A mark left: nothing goes out.
  await press("C-c C-c");
  expect(await echoText()).toContain(`Line ${line} holds a conflict mark`);
  expect(await editing()).toBe(true);
  expect(await disk("edit.org")).toBe(theirs);
  // Robert keeps both lines, and a line of equal signs, which is no mark.
  const resolved = value.replace(
    "<<<<<<< yours\nThe kiln reached its cone at one.\n=======\nThe kiln reached its cone at noon, and cooled for a day.\n>>>>>>> the file\n",
    "The kiln reached its cone at one.\n=======\nIt cooled for a day.\n",
  );
  await js(`${FIELD}.select()`);
  await insert(resolved);
  await press("C-c C-c");
  await untilEditing(false);
  await waitFor(
    async () => (await disk("edit.org")) === resolved,
    "the resolved text on disk",
  );
  await Bun.write(join(FOLDER, "edit.org"), before);
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("cooled overnight")`,
  );
});

test("a change on disk during an edit stays out of the edit, and the accept merges both", async () => {
  const before = await disk("edit.org");
  await placeCursor("It clicks twice.", 0);
  await press("e");
  await untilEditing(true);
  await press("C-e");
  await type(" Loud");
  const edited = await fieldValue();
  await Bun.write(
    join(FOLDER, "edit.org"),
    before.replace("The end of the file.", "The end of the file, from Emacs."),
  );
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("from Emacs")`,
  );
  expect(await fieldValue()).toBe(edited);
  await press("C-c C-c");
  await untilEditing(false);
  await waitFor(async () => {
    const now = await disk("edit.org");
    return (
      now.includes("It clicks twice. Then it stops Loud\n") &&
      now.includes("from Emacs.")
    );
  }, "both changes on disk");
  await Bun.write(join(FOLDER, "edit.org"), before);
  await until(
    `!document.querySelector("#doc .org-file").textContent.includes("from Emacs")`,
  );
});

test("during an edit the tree shows the edit's headings, a row of the file moves the cursor, another file and a heading's command wait for the edit's end", async () => {
  await placeCursor("Words before", 0);
  await press("e");
  await untilEditing(true);
  await press("C-e");
  await insert("\n* A new heading\nIts text.");
  // At a pause, the tree shows the new heading, at the cursor.
  await waitFor(
    async () => (await selected())[0] === "h:edit.org::*A new heading",
    "the new heading in the tree",
  );
  expect(await rows()).toContain("h:edit.org::*Preface");
  expect(await place()).toEqual({
    file: "edit.org",
    heading: "*A new heading",
  });
  // The tree takes the keys, and its moves move the edit's cursor.
  await press("s-b");
  expect(await inDocument()).toBe(false);
  await press("n");
  expect(await selected()).toEqual(["h:edit.org::*Preface"]);
  await waitFor(
    async () =>
      (await fieldCursor()) === (await fieldValue()).indexOf("* Preface"),
    "the cursor at Preface",
  );
  await press("x");
  expect(await echoText()).toBe(
    "Finish the edit of edit.org first: C-c C-c accepts it, C-c C-k drops it",
  );
  await clickRow("f:inbox.org");
  expect(await echoText()).toBe(
    "Finish the edit of edit.org first: C-c C-c accepts it, C-c C-k drops it",
  );
  expect((await place()).file).toBe("edit.org");
  // RET goes back into the edit.
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  expect(await editing()).toBe(true);
  await press("C-c C-k");
  await untilEditing(false);
  expect(await rows()).not.toContain("h:edit.org::*A new heading");
});

test("new code during an edit comes back into the edit, with its text, its start, its cursor, and its scroll", async () => {
  await placeCursor("Line 70 of the notes.", 5);
  await press("e");
  await untilEditing(true);
  await type("seventy ");
  // A change on disk after the edit's start, which the accept merges.
  const before = await disk("edit.org");
  const theirs = before.replace("The end of the file.", "The end, from disk.");
  await Bun.write(join(FOLDER, "edit.org"), theirs);
  await until(
    `document.querySelector("#doc .org-file").textContent.includes("from disk")`,
  );
  await press("C-n");
  const value = await fieldValue();
  const at = await fieldCursor();
  const scroll = await js<number>(`${FIELD}.scrollTop`);
  // The frame hears of new code, as at an apply, and reloads at a pause.
  const pages = dashboard?.pages as unknown as {
    open: Set<{ page: string; write(text: string): void }>;
  };
  await js("window.old = true");
  for (const entry of pages.open)
    if (entry.page === "frame")
      entry.write(
        `event: code\ndata: ${JSON.stringify({ script: "new", style: "new", styleUrl: "/new.css" })}\n\n`,
      );
  await until(`!window.old && !!${FIELD}`);
  expect(await fieldValue()).toBe(value);
  expect(await fieldCursor()).toBe(at);
  expect(
    Math.abs((await js<number>(`${FIELD}.scrollTop`)) - scroll),
  ).toBeLessThan(2);
  expect(await modeLine()).toBe("Editing *");
  await until(`document.activeElement === ${FIELD}`);
  // The start stayed the text before the change on disk, so both stay.
  await press("C-c C-c");
  await untilEditing(false);
  await waitFor(async () => {
    const now = await disk("edit.org");
    return (
      now.includes("Line seventy 70 of the notes.") && now.includes("from disk")
    );
  }, "both changes on disk");
});

/** Shows the buffer whose entry in the buffer menu matches `words`. */
async function pickBuffer(words: string) {
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await type(words);
  await press("RET");
  await until(`!document.getElementById("palette").open`);
}
/** Starts an edit at `part` and types `text`, and waits past the pause, after which the window remembers the edit. */
async function typeInEdit(part: string, text: string) {
  await placeCursor(part, 0);
  await press("e");
  await untilEditing(true);
  await type(text);
  await Bun.sleep(700);
  return { value: await fieldValue(), at: await fieldCursor() };
}
/** Waits until the edit is back with `value` and its cursor at `at`, with the keys. */
async function untilEditBack({ value, at }: { value: string; at: number }) {
  await until(`location.pathname === "/notes" && !!${FIELD}`);
  expect(await fieldValue()).toBe(value);
  expect(await fieldCursor()).toBe(at);
  expect(await modeLine()).toBe("Editing *");
  await until(`document.activeElement === ${FIELD}`);
}

test("Back and Forward during an edit come back into it, with its text, its star, and its cursor, and after an accept to the document", async () => {
  const before = await disk("edit.org");
  await openEdit();
  await pickBuffer("Overview");
  await until(`location.pathname === "/"`);
  await pickBuffer("Notes");
  await until(`location.pathname === "/notes" && !!${section(EDIT_KEY)}`);
  if (!(await inDocument())) await press("RET");
  const kept = await typeInEdit("cone at noon", "hot ");
  await js("history.back()");
  await until(`location.pathname === "/"`);
  await js("history.forward()");
  await untilEditBack(kept);
  // After an accept, the window remembers no edit.
  await press("C-c C-c");
  await untilEditing(false);
  await waitFor(
    async () => (await disk("edit.org")).includes("hot cone at noon"),
    "the edit on disk",
  );
  await js("history.back()");
  await until(`location.pathname === "/"`);
  await js("history.forward()");
  await until(
    `location.pathname === "/notes" && !!document.querySelector("#doc .org-section")`,
  );
  await Bun.sleep(300);
  expect(await editing()).toBe(false);
  await Bun.write(join(FOLDER, "edit.org"), before);
  await until(
    `!document.querySelector("#doc .org-file").textContent.includes("hot cone")`,
  );
});

test("a switch to another buffer during an edit and back comes back into the edit", async () => {
  if (!(await inDocument())) await press("RET");
  const kept = await typeInEdit("It clicks twice.", "Then ");
  await pickBuffer("Overview");
  await until(`location.pathname === "/"`);
  await press("C-x <left>");
  await untilEditBack(kept);
});

test("a reload during an edit comes back into the edit", async () => {
  const kept = { value: await fieldValue(), at: await fieldCursor() };
  await js("window.old = true; location.reload()");
  await until(`!window.old`);
  await untilEditBack(kept);
  await press("C-c C-k");
  await untilEditing(false);
});

test("Copilot's suggestion shows in the edit at the end of a line while notes.copilot holds, and none with it off", async () => {
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  /** Turns Copilot on, and notes.copilot to `on`, and waits until the page has it. copilot-inside-text keeps its default, false. */
  const notesCopilot = async (on: boolean) => {
    await Bun.write(
      file,
      `${saved}completion:\n  copilot: true\n  copilot-idle-delay: 50\nnotes:\n  copilot: ${on}\n`,
    );
    await until(
      `(() => { const v = JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}"); return v.completion?.copilot === true && v.notesCopilot === ${on}; })()`,
    );
  };
  const suggestion = () => text(".edit .copilot");
  /** Opens the edit at the end of the line of `part`, and types a word there. */
  const typeAtEnd = async (part: string) => {
    await placeCursor(part, 4);
    await press("e");
    await untilEditing(true);
    await press("C-e");
    await type(" and");
  };
  try {
    await notesCopilot(true);
    // The end of a line in the middle of the file, before a heading.
    await typeAtEnd("It clicks twice");
    // The stand-in gets the file's text and no conversation.
    await waitFor(
      async () => (await suggestion()) === " one two\nthree blind",
      "the suggestion at the line's end",
    );
    await press("C-M-<right>");
    await waitFor(
      async () => (await suggestion()) === " two\nthree blind",
      "the rest of the suggestion",
    );
    expect((await fieldValue()).includes(" and one\n* Glaze tests\n")).toBe(
      true,
    );
    await press("C-c C-k");
    await untilEditing(false);

    // The end of a line before a list item asks too.
    await typeAtEnd("The kiln reached");
    await waitFor(
      async () => (await suggestion()) === " one two\nthree blind",
      "the suggestion at the end of a line before a list item",
    );
    await press("C-c C-k");
    await untilEditing(false);

    // Inside a line with text after the cursor: a pause asks nothing,
    // and copilot-complete asks by hand.
    await placeCursor("The kiln reached", 4);
    await press("e");
    await untilEditing(true);
    await type(" and");
    await Bun.sleep(500);
    expect(await suggestion()).toBeNull();
    await press("C-c q c");
    await waitFor(
      async () => (await suggestion()) === " one two\nthree blind",
      "the suggestion of copilot-complete",
    );
    await press("C-c C-k");
    await untilEditing(false);

    await notesCopilot(false);
    await typeAtEnd("It clicks twice");
    await Bun.sleep(500);
    expect(await suggestion()).toBeNull();
    await press("C-c q c");
    await waitFor(
      async () => (await echoText()) === "Copilot is off here in config.yaml",
      "the echo of copilot-complete",
    );
    expect(await suggestion()).toBeNull();
    await press("C-c C-k");
    await untilEditing(false);
  } finally {
    await Bun.write(file, saved);
  }
});

test("in a narrow window the edit shows in the document's part, and the tree in its own", async () => {
  await setWidth(390);
  /** The height of the page's mode line, one row is 36 px, when no segment that shows lies over the next. */
  const modeLineHeight = () =>
    js<number>(`(() => {
      const line = document.querySelector(".notes-page .mode-line");
      const shown = [...line.querySelectorAll(".segment")]
        .filter((s) => s.checkVisibility())
        .map((s) => s.getBoundingClientRect());
      const apart = shown.every((r, i) => i === 0 || shown[i - 1].right <= r.left + 0.5);
      return apart ? line.getBoundingClientRect().height : -1;
    })()`);
  try {
    expect(await modeLineHeight()).toBeWithin(30, 40);
    // A source block's language stands above its code, not over it.
    expect(
      await js<boolean>(`(() => {
        const pre = document.querySelector("#doc pre.org-code");
        const lang = pre.querySelector(".org-lang").getBoundingClientRect();
        const code = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT).nextNode();
        const r = document.createRange();
        r.selectNodeContents(code);
        return r.getClientRects()[0].top >= lang.bottom - 0.5;
      })()`),
    ).toBe(true);
    await placeCursor("It clicks", 0);
    await press("e");
    await untilEditing(true);
    await type("x");
    expect(await modeLine()).toBe("Editing *");
    expect(await modeLineHeight()).toBeWithin(30, 40);
    // The file's path shortens only as far as the room asks.
    expect(
      await js<string>(
        `(() => { const f = document.querySelector("#file"); return f.scrollWidth <= f.clientWidth ? "whole" : "short"; })()`,
      ),
    ).toBe("whole");
    expect(await shows(".edit")).toBe(true);
    expect(await shows(".tree")).toBe(false);
    expect(
      await js<boolean>(`document.querySelector(".to-tree").checkVisibility()`),
    ).toBe(true);
    expect(await js<boolean>(FITS)).toBe(true);
    await press("s-b");
    expect(await shows(".tree")).toBe(true);
    expect(await shows(".edit")).toBe(false);
    await press("RET");
    await until(`document.activeElement === ${FIELD}`);
    expect(await shows(".edit")).toBe(true);
    await press("C-c C-k");
    await untilEditing(false);
    expect(await shows(".doc")).toBe(true);
  } finally {
    await setWidth(1400);
  }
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

test("into the edit and back far down the long file keeps the cursor's character and its line's height", async () => {
  await openLong();
  await press("C-s");
  await type("Line 3 of section 1200,");
  await press("RET");
  const pos = await sourceAt("long.org", "Line 3 of section 1200,", 23);
  await untilCursor(pos);
  await js(
    `getSelection().focusNode.parentElement.scrollIntoView({ block: "center" })`,
  );
  const y = await docTop();
  const scroll = await docScroll();
  let asked = Date.now();
  await press("e");
  await waitFor(
    async () => (await editing()) && (await fieldCursor()) === pos,
    "the edit at the cursor",
  );
  console.log(`The switch into the edit took ${Date.now() - asked} ms.`);
  expect(Math.abs((await fieldTop()) - y)).toBeLessThan(4);
  // Its two texts are too large for the window's memory.
  expect(await echoText()).toContain(
    "This file is too large to keep its edit when the window shows another page",
  );
  asked = Date.now();
  await press("C-c C-k");
  await untilEditing(false);
  await untilCursor(pos);
  console.log(`The switch back took ${Date.now() - asked} ms.`);
  expect(Math.abs((await docScroll()) - scroll)).toBeLessThan(2);
  // Out of the edit at another place: the cursor's line keeps its height.
  await press("e");
  await untilEditing(true);
  await press("C-u 3 0 C-n C-a C-f C-f C-f");
  const moved = await fieldCursor();
  const top = await fieldTop();
  await press("C-c C-c");
  await untilEditing(false);
  await untilCursor(moved);
  expect(Math.abs((await docTop()) - top)).toBeLessThan(4);
});

test("C-u k erases a heading for good after the dialog's question, also in trash.org", async () => {
  const links = "h:trash.org::*Links";
  await load(
    new URL(
      `/notes#${new URLSearchParams({ file: "trash.org", heading: "*Links" })}`,
      base,
    ).href,
  );
  await until(`!!${section(links)}`);
  await press("C-u k");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  expect(await text("dialog.confirm[open] [data-question]")).toBe(
    "Erase this heading for good?",
  );
  await press("y");
  await waitFor(
    async () => !(await disk("trash.org")).includes("* Links"),
    "the heading gone from trash.org",
  );
  await until(`!${section(links)}`);
});

// ---------------------------------------------------------------------------
// The org keys in the rendered document: each writes the file at once, as
// an accept of the edit does.

const OUTLINE_FILE = `#+TITLE: Outline

Text before the headings.
* TODO Fire the kiln
Load the shelves.
** Check the cones
* Glaze
Mix the batch.
* Last
The end.
`;
const OUTLINE_KEY = "h:outline.org::*Fire the kiln";

/** Writes outline.org as OUTLINE_FILE, and opens it in the document with the document's keys. */
async function openOutline() {
  await Bun.write(join(FOLDER, "outline.org"), OUTLINE_FILE);
  await load(
    new URL(
      `/notes#${new URLSearchParams({ file: "outline.org", heading: "*Fire the kiln" })}`,
      base,
    ).href,
  );
  await until(`!!${section(OUTLINE_KEY)}`);
  await press("RET");
  await until(
    `document.querySelector(".notes-page").classList.contains("in-document")`,
  );
}
/** Waits until outline.org on disk is `want`, with no word of the cursor in the echo area. */
async function untilOutline(want: string, what: string) {
  await waitFor(async () => (await disk("outline.org")) === want, what).catch(
    async () => {
      expect(await disk("outline.org")).toBe(want);
    },
  );
  expect(await echoText()).not.toContain("cursor");
}

test("in the document, M-← and M-↓ write the file at once, two keys in a row each on the text before, and the cursor stays on its heading", async () => {
  await openOutline();
  await putCursor("Check the cones", 2);
  await press("M-<left>");
  const promoted = OUTLINE_FILE.replace(
    "** Check the cones",
    "* Check the cones",
  );
  await untilOutline(promoted, "the promoted heading on disk");
  await untilCursor(promoted.indexOf("Check the cones") + 2);
  // Two moves without a wait: the second runs on the text that the first wrote.
  await putCursor("Fire the kiln", 0);
  await press("M-<down>");
  await press("M-<down>");
  const moved = `#+TITLE: Outline

Text before the headings.
* Check the cones
* Glaze
Mix the batch.
* TODO Fire the kiln
Load the shelves.
* Last
The end.
`;
  await untilOutline(moved, "the subtree two places down");
  await until(
    `document.querySelector("#doc .org-file").textContent.indexOf("Fire the kiln") > document.querySelector("#doc .org-file").textContent.indexOf("Mix the batch")`,
  );
  await untilCursor(moved.indexOf("Fire the kiln"));
  expect(await selected()).toEqual(["h:outline.org::*Fire the kiln"]);
});

test("in the document, S-→ cycles the TODO word on a heading's line, and off it the key and the file stay as they are", async () => {
  await openOutline();
  await putCursor("Glaze", 1);
  await press("S-<right>");
  const todo = OUTLINE_FILE.replace("* Glaze", "* TODO Glaze");
  await untilOutline(todo, "the TODO word on disk");
  await putCursor("Mix the batch", 2);
  expect(await prevented("S-<right>")).toBe(false);
  expect(await prevented("M-<left>")).toBe(false);
  expect(await disk("outline.org")).toBe(todo);
});

test("in the app, M-← off a heading's line in the document is Back", async () => {
  await openOutline();
  await putCursor("Mix the batch", 2);
  // A stand-in of the app's bridge, and of Back.
  await js(
    "window.amaApp = {}; window.backs = 0; history.back = () => { window.backs++; }",
  );
  try {
    await press("M-<left>");
    expect(await js<number>("window.backs")).toBe(1);
  } finally {
    await js("delete window.amaApp; delete history.back; delete window.backs");
  }
  expect(await disk("outline.org")).toBe(OUTLINE_FILE);
});

test("in the document, C-c C-d sets the DEADLINE from the palette, and C-c . puts a timestamp at the cursor", async () => {
  await openOutline();
  await putCursor("Glaze", 1);
  await press("C-c C-d");
  await until(`document.getElementById("palette").open`);
  expect(
    await js<boolean>(`!!document.querySelector("dialog.confirm[open]")`),
  ).toBe(false);
  await type("2026-12-24");
  await press("RET");
  await until(`!document.getElementById("palette").open`);
  const deadline = OUTLINE_FILE.replace(
    "* Glaze\n",
    "* Glaze\nDEADLINE: <2026-12-24 Thu>\n",
  );
  await untilOutline(deadline, "the DEADLINE on disk");
  await putCursor("Mix the batch", 4);
  await press("C-c .");
  await until(`document.getElementById("palette").open`);
  await type("2026-12-25");
  await press("RET");
  await until(`!document.getElementById("palette").open`);
  await untilOutline(
    deadline.replace("Mix the batch", "Mix <2026-12-25 Fri>the batch"),
    "the timestamp on disk",
  );
});

test("in the document, C-c C-x C-w cuts a subtree into the kill ring, and C-c C-x C-y pastes it at the cursor's line", async () => {
  await openOutline();
  await putCursor("Glaze", 0);
  await press("C-c C-x C-w");
  const cut = OUTLINE_FILE.replace("* Glaze\nMix the batch.\n", "");
  await untilOutline(cut, "the subtree out of the file");
  await putCursor("Fire the kiln", 0);
  await press("C-c C-x C-y");
  const pasted = cut.replace(
    "* TODO Fire the kiln",
    "* Glaze\nMix the batch.\n* TODO Fire the kiln",
  );
  await untilOutline(pasted, "the subtree before the kiln's heading");
});

test("in the document, M-x runs an org key at the cursor, M-← with selected text on a heading's line promotes it, and the tree has none of the keys", async () => {
  await openOutline();
  // Moves by the keys, which the tree's selection follows, as the palette's
  // end puts the cursor back into the selected heading.
  await press("C-c C-n");
  await press("C-c C-n");
  expect(await cursor()).toBe(OUTLINE_FILE.indexOf("Glaze"));
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("note-move-subtree-down");
  await press("RET");
  await until(`!document.getElementById("palette").open`);
  const moved = OUTLINE_FILE.replace(
    "* Glaze\nMix the batch.\n* Last\nThe end.\n",
    "* Last\nThe end.\n* Glaze\nMix the batch.\n",
  );
  await untilOutline(moved, "Glaze below Last");
  await js(`(() => {
    const piece = [...document.querySelectorAll("#doc [data-s]")].find((p) => p.textContent.includes("Check the cones"));
    getSelection().setBaseAndExtent(piece.firstChild, 0, piece.firstChild, 5);
  })()`);
  await press("M-<left>");
  await untilOutline(
    moved.replace("** Check the cones", "* Check the cones"),
    "the promoted heading",
  );
  // In the tree, C-c C-d neither deletes nor sets a date.
  await press("u");
  await until(
    `!document.querySelector(".notes-page").classList.contains("in-document")`,
  );
  await press("C-c C-d");
  expect(await echoText()).toBe("C-c C-d is undefined");
  expect(
    await js<boolean>(`!!document.querySelector("dialog.confirm[open]")`),
  ).toBe(false);
});

test("in the document, M-RET writes a new heading and opens the edit on its line, where its title gets typed", async () => {
  await openOutline();
  await putCursor("Glaze", 5);
  await press("M-RET");
  await untilEditing(true);
  const value = await fieldValue();
  const at = await fieldCursor();
  expect(value.slice(value.lastIndexOf("\n", at - 1) + 1, at)).toBe("* ");
  expect(value).toBe(await disk("outline.org"));
  await type("Fire again");
  await press("C-c C-c");
  await untilEditing(false);
  await waitFor(
    async () => (await disk("outline.org")).includes("\n* Fire again\n"),
    "the new heading's title on disk",
  );
});

test("in the document, a key while a write is on its way waits for it, and runs on the text that it wrote", async () => {
  await openOutline();
  // The first write of the file waits for the check's word before it goes
  // out, and the check keeps the text that each write started from.
  await js(`(() => {
    const send = window.fetch;
    window.starts = [];
    const gate = new Promise((done) => { window.release = done; });
    window.fetch = async (url, options) => {
      if (String(url).endsWith("/api/org/file") && options?.method === "POST") {
        window.starts.push(JSON.parse(options.body).start);
        if (window.starts.length === 1) await gate;
      }
      return send(url, options);
    };
    window.sendBack = send;
  })()`);
  try {
    await putCursor("Glaze", 1);
    await press("M-<up>");
    await press("S-<right>");
    // The second key waits while the first write is held.
    expect(await js<number>("window.starts.length")).toBe(1);
    await js("window.release()");
    const moved = OUTLINE_FILE.replace(
      "* TODO Fire the kiln\nLoad the shelves.\n** Check the cones\n* Glaze\nMix the batch.\n",
      "* Glaze\nMix the batch.\n* TODO Fire the kiln\nLoad the shelves.\n** Check the cones\n",
    );
    await untilOutline(
      moved.replace("* Glaze", "* TODO Glaze"),
      "the move, and then the TODO word on the moved heading",
    );
    expect(await js<string[]>("window.starts")).toEqual([OUTLINE_FILE, moved]);
  } finally {
    await js(
      "window.release(); window.fetch = window.sendBack; delete window.sendBack; delete window.starts; delete window.release",
    );
  }
});
