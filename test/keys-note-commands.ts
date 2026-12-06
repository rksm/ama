// Browser check of the note commands that work from any page (ORG-NOTES.org,
// step 6), in headless Chrome. Run it with `just keys`.
//
// A test dashboard reads made-up org files from its own notes folder: the
// folder "notes" of its state folder, which holds no inbox.org at the
// start. The check captures a note with C-c n s on a conversation page, into
// the conversation's default file, and on the overview, into inbox.org,
// which the accept makes, after a reject that writes nothing. It lists all
// notes with C-c n L, narrows the list by a word of a note's text, and
// opens the note. It inserts a note's link with C-c n i in the prompt box,
// as a Markdown link, which gives the note an ID first, and in the notes
// page's edit, as an id: link. It starts one fake agent, which a tie names.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("note-commands");
const FOLDER = join(session.dir, "state", "notes");

setDefaultTimeout(CHECK_MS);

const RELAY = `#+TITLE: Relay

* The relay as a whole
:PROPERTIES:
:ID:       relay-whole
:CREATED:  [2026-12-03 Thu 08:00]
:AMA_SOURCE: ama:local:work
:AMA_FROM: work
:END:
What the relay is for.`;

const JOURNAL = `#+TITLE: Journal

* Kiln timer
The glaze firing needs a slow cool down.
* TODO Buy clay                                                       :shop:
:PROPERTIES:
:ID:       buy-clay
:END:
Stoneware, two bags.
`;

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

const read = (path: string) => readFileSync(join(FOLDER, path), "utf8");
/** Waits until the file at `path` passes `check`. */
const untilDisk = (path: string, check: (text: string) => boolean) =>
  waitFor(
    () => existsSync(join(FOLDER, path)) && check(read(path)),
    `${path} on disk`,
  );
const paletteOpen = `!!document.querySelector("#palette[open]")`;
/** The labels of the palette's entries. */
const entries = () =>
  js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
  );
const placeholder = () =>
  js<string>(`document.querySelector("#palette-input").placeholder`);
const editBox = `document.querySelector("#edit textarea")`;
/** The address's hash, which names the notes page's file and heading. */
const place = () =>
  js<Record<string, string>>(
    "Object.fromEntries(new URLSearchParams(location.hash.slice(1)))",
  );

/** Loads the overview, and waits until its rows show, so that it hears keys. */
async function loadOverview() {
  await load(new URL("/", base).href);
  await until(`document.querySelectorAll("#rows tr[data-key]").length >= 1`);
}

/** Loads the conversation, and waits until the prompt box has the focus and the card of its note shows. */
async function loadConversation() {
  await load(new URL("/agents/local/work", base).href);
  await until(`!!document.querySelector(".card")`);
}

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("relay", "relay", "/tmp");
  await session.agent("work", workspace, { folder: "/tmp" });
  mkdirSync(join(FOLDER, "projects"), { recursive: true });
  await Bun.write(join(FOLDER, "projects", "relay.org"), RELAY);
  await Bun.write(join(FOLDER, "journal.org"), JOURNAL);
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/org/tree", base));
    const tree = (await res.json()) as { files: unknown[] };
    return tree.files.length === 2;
  }, "the notes folder");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("C-c n s on a conversation offers its default file first, and the edit starts a heading at the file's end", async () => {
  await loadConversation();
  await js("document.activeElement?.blur()");
  await press("C-c n s");
  await until(paletteOpen);
  await waitFor(
    async () => (await entries()).length === 2,
    "the files in the palette",
  );
  expect(await placeholder()).toBe("The file of the new note");
  // The file of the conversation's newest note (D7).
  expect(await entries()).toEqual(["projects/relay.org", "journal.org"]);
  await press("RET");
  await until(`location.pathname === "/notes" && !!${editBox}`);
  await until(`document.activeElement === ${editBox}`);
  const box = await js<{ value: string; at: number }>(
    `({ value: ${editBox}.value, at: ${editBox}.selectionStart })`,
  );
  expect(box.value).toBe(`${RELAY}\n* `);
  expect(box.at).toBe(box.value.length);
  // The address no longer asks for a capture, so Back or a reload makes none.
  expect(await place()).toEqual({ file: "projects/relay.org" });
  await type("Captured beside the relay");
  await press("C-c C-c");
  await untilDisk("projects/relay.org", (t) =>
    t.endsWith("What the relay is for.\n* Captured beside the relay"),
  );
  await until(`!${editBox}`);
});

test("C-c n s elsewhere offers inbox.org, a reject writes nothing, and an accept makes the file", async () => {
  await loadOverview();
  await press("C-c n s");
  await until(paletteOpen);
  await waitFor(
    async () => (await entries()).length === 3,
    "the files in the palette",
  );
  expect((await entries())[0]).toBe("inbox.org");
  expect(
    await js<string>(
      `document.querySelector("#palette-list li .label small").textContent`,
    ),
  ).toBe("a new file");
  await press("RET");
  await until(`document.activeElement === ${editBox}`);
  expect(await js<string>(`${editBox}.value`)).toBe("* ");
  await type("Dropped");
  await press("C-c C-k");
  await until(`!${editBox}`);
  expect(existsSync(join(FOLDER, "inbox.org"))).toBe(false);

  await loadOverview();
  await press("C-c n s");
  await until(paletteOpen);
  await waitFor(
    async () => (await entries())[0] === "inbox.org",
    "inbox.org in the palette",
  );
  await press("RET");
  await until(`document.activeElement === ${editBox}`);
  await type("First in the inbox");
  await press("C-c C-c");
  await untilDisk("inbox.org", (t) => t === "* First in the inbox");
});

test("C-c n L lists the notes whose title or text holds the typed word, and RET opens one", async () => {
  await loadOverview();
  await press("C-c n L");
  await until(paletteOpen);
  expect(await placeholder()).toBe("All notes");
  // Too short a word asks for more.
  await type("gl");
  expect(await entries()).toEqual([
    "Type 3 letters or more of a note's title or text",
  ]);
  // A word of the text only.
  await type("aze");
  await waitFor(
    async () => (await entries())[0] === "Kiln timer",
    "the note in the list",
  );
  expect(await entries()).toEqual(["Kiln timer"]);
  expect(
    await js<string>(
      `document.querySelector("#palette-list li .aside").textContent`,
    ),
  ).toBe("journal.org");
  await press("RET");
  await until(`location.pathname === "/notes"`);
  expect(await place()).toEqual({
    file: "journal.org",
    heading: "*Kiln timer",
  });
  // On the notes page, C-c n l is the list of all notes too.
  await press("C-c n l");
  await until(paletteOpen);
  expect(await placeholder()).toBe("All notes");
  await type("clay");
  await waitFor(
    async () => (await entries())[0] === "Buy clay",
    "the note in the list",
  );
  // Its TODO word and its tag.
  expect(
    await js<string>(
      `document.querySelector("#palette-list li .chip").textContent + " " + document.querySelector("#palette-list li .label-chip").textContent`,
    ),
  ).toBe("TODO shop");
  await press("ESC");
});

test("C-c n i inserts a Markdown link in the prompt box, after it gave the note an ID", async () => {
  await loadConversation();
  await press("C-c n i");
  await until(paletteOpen);
  await type("kiln");
  await waitFor(
    async () => (await entries())[0] === "Kiln timer",
    "the note in the list",
  );
  await press("RET");
  await untilDisk("journal.org", (t) =>
    /\* Kiln timer\n:PROPERTIES:\n:ID: +\S+\n/.test(t),
  );
  const id = /:ID: +(\S+)/.exec(read("journal.org"))?.[1];
  await until(
    `document.querySelector("#dock textarea").value === ${JSON.stringify(`[Kiln timer](ama:note:${id})`)}`,
  );
});

test("C-c n i inserts an id: link in the notes page's edit", async () => {
  await load(
    new URL("/notes#file=inbox.org&heading=*First%20in%20the%20inbox", base)
      .href,
  );
  await until(`!!document.querySelector("#doc .org-h")`);
  await press("e");
  await until(`document.activeElement === ${editBox}`);
  await press("M->");
  await press("C-c n i");
  await until(paletteOpen);
  await type("clay");
  await waitFor(
    async () => (await entries())[0] === "Buy clay",
    "the note in the list",
  );
  await press("RET");
  await until(
    `${editBox}.value === "* First in the inbox[[id:buy-clay][Buy clay]]"`,
  );
  await press("C-c C-k");
});
