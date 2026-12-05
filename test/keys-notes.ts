// Browser check of the notes page (ORG-NOTES.org, "The notes page"), in
// headless Chrome. Run it with `just keys`.
//
// A test dashboard reads made-up org files from its own notes folder: the
// folder "notes" of its state folder, since its config sets no notes-dir.
// The check walks the tree with its keys, opens and closes folders and
// files, and goes into the document and back, which follows the selected
// row. It changes a file on disk and sees the tree and the document follow
// without a reload, reloads the page and comes back to the same place, and
// shows one part at a time in a narrow window. It starts no agent.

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
  type,
  until,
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
/** The heading's line at the document's top: the text right after the mark of its place. */
const DOC_TOP = `(() => {
  const doc = document.querySelector("#doc");
  const mark = doc.querySelector(".org-text .at");
  if (!mark) return null;
  const y = mark.getBoundingClientRect().top - doc.getBoundingClientRect().top;
  return { y, line: mark.nextSibling?.textContent.split("\\n")[0] ?? "" };
})()`;
const docTop = () => js<{ y: number; line: string } | null>(DOC_TOP);
const inDocument = () =>
  js<boolean>(
    `document.querySelector(".notes-page").classList.contains("in-document")`,
  );
const shows = (selector: string) =>
  js<boolean>(`!!document.querySelector("${selector}")?.checkVisibility()`);

/**
 * Waits until the selected row is `key` and the document shows its place
 * at its top, or as far up as the document scrolls.
 */
async function untilShows(key: string, line: string) {
  await until(
    `document.querySelector("#rows .row.selected")?.dataset.key === ${JSON.stringify(key)}`,
  );
  await waitFor(async () => {
    const top = await docTop();
    const end = await js<boolean>(
      `(() => { const doc = document.querySelector("#doc"); return doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 1; })()`,
    );
    return (
      top !== null &&
      top.line === line &&
      top.y >= -1 &&
      (top.y < 30 || (end && top.y < 600))
    );
  }, `the document at "${line}"`);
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

beforeAll(async () => {
  session.start();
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
  await untilShows("f:projects/tidepool.org", "#+TITLE: Tidepool");
  expect(await place()).toEqual({ file: "projects/tidepool.org" });
  // TAB opens the file: its headings, each with its tags and its tie.
  await press("TAB");
  await until(`document.querySelectorAll("#rows .row").length === 8`);
  await press("n");
  await untilShows(
    "h:projects/tidepool.org::id:replay-speed-a1b2c",
    "* Replay speed                                                      :replay:",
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
    "* Cache eviction",
  );
  expect(await place()).toEqual({
    file: "projects/tidepool.org",
    heading: "*Cache eviction::2",
  });
  await press("<up>");
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "* Cache eviction",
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
  await untilShows("h:inbox.org::*Call the plumber", "* TODO Call the plumber");
  await press("RET");
  expect(await inDocument()).toBe(true);
  await press("n n");
  await untilShows(
    "h:inbox.org::*Ideas",
    "* Ideas                                                               :idea:",
  );
  await press("p");
  await untilShows("h:inbox.org::*Return the books", "* DONE Return the books");
  expect(await inDocument()).toBe(true);
  await press("u");
  expect(await inDocument()).toBe(false);
  // n moves the tree's selection again.
  await press("n");
  await untilShows(
    "h:inbox.org::*Ideas",
    "* Ideas                                                               :idea:",
  );
  await press("s-f");
  expect(await inDocument()).toBe(true);
  await press("s-b");
  expect(await inDocument()).toBe(false);
});

test("a change of a file on disk shows without a reload, and the tree keeps its selection, its open folders, and its scroll", async () => {
  await press("M-<");
  await press("<right> <down> <right>");
  await press("<down> <down>");
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "* Cache eviction",
  );
  const docScroll = await js<number>(
    `document.querySelector("#doc").scrollTop`,
  );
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
  // The document shows the new text, and keeps its place, one line lower.
  await until(
    `document.querySelector("#doc .org-text").textContent.includes("New first heading")`,
  );
  const now = await js<number>(`document.querySelector("#doc").scrollTop`);
  expect(Math.abs(now - docScroll)).toBeLessThan(30);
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
    "* Cache eviction",
  );
  // From another page and back, the window comes back to its place too.
  await press("q");
  await until(`location.pathname === "/"`);
  await press("C-c n a");
  await until(`location.pathname === "/notes"`);
  await untilShows(
    "h:projects/tidepool.org::*Cache eviction",
    "* Cache eviction",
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
    "* Replay speed                                                      :replay:",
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
      "* Cache eviction",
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
