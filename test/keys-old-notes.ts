// Browser check of the Markdown notes (BRIEF.org, "Notes"), whose page is /old-notes
// until the org notes replace them (ORG-NOTES.org, step 5), in headless Chrome. Run
// it with `just keys`.
//
// It starts a session of fake agents (test/fake-session.ts): "work", whose
// Claude conversation the check writes, and "old", which closes. Notes come
// through the API: one on a reply of each, with a link and check boxes, and
// one without a conversation. A conversation shows its notes beside their
// blocks, right of the column in a wide window and under the block in a
// narrow one. s-f steps into a note and s-b back, C-' jumps into a note's
// text and out of it, the note keys mark it done, check its boxes, and
// edit it, N writes a note that marks the selected text, which its block
// highlights, M-. goes to that text and M-, back, j shows a note on the notes
// page, an edit keeps a change that comes from elsewhere meanwhile, and
// C-c n b and C-c n l hide and list the notes. A note's ⋯ opens its
// actions on both pages. The notes page lists every note in groups, with
// each note's head on its title's row, adds sections and notes, moves the
// cursor through the headings and renames a section, edits and deletes
// notes, filters, groups, and sorts them through the palette, and goes to a
// note's block. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ClosedAgentJson } from "../src/view/closed.ts";
import type { Note } from "../src/view/notes.ts";
import type { AgentsJson } from "../src/view/view.ts";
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
  untilClipboard,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("notes");
const CLAUDE_DIR = join(session.dir, "claude");
const workSession = crypto.randomUUID();
const oldSession = crypto.randomUUID();

setDefaultTimeout(CHECK_MS);

let clock = Date.parse("2026-12-03T07:00:00Z");
const line = (record: object) => {
  clock += 1000;
  return `${JSON.stringify({ timestamp: new Date(clock).toISOString(), ...record })}\n`;
};
const prompt = (text: string) =>
  line({ type: "user", message: { role: "user", content: text } });
const reply = (text: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });

/** The address of the block that starts the line at `index`: its offset, its place, and its time in base 36. */
const addressOf = (lines: string[], index: number) => {
  const at = Buffer.byteLength(lines.slice(0, index).join(""));
  const time = Date.parse(JSON.parse(lines[index] as string).timestamp);
  return `${at}.0.${time.toString(36)}`;
};

const WORK = [
  prompt("Plan the relay"),
  reply("The relay waits for the token, and then it sends."),
  prompt("And the tests?"),
  reply("The tests run on the fake harness, one by one."),
  prompt("Thanks"),
  reply("Done."),
];
const OLD = [prompt("Old question"), reply("Old answer to keep")];
const RELAY = addressOf(WORK, 1);
const TESTS = addressOf(WORK, 3);

const PLAN = `# Relay plan

The relay waits. See [the RFC](https://example.com/rfc).

- [ ] Write the ticket
- [ ] Ping the team
`;

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let origin = "";
let closedPage = "";
let plan = "";
/** The note that N wrote on the text "the fake harness". */
let marked = "";

/** Sends a request to the dashboard's API, as a page of its own would. */
async function api<T>(path: string, body?: object): Promise<T> {
  const res = await fetch(new URL(path, base), {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", origin },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}
const notes = async () =>
  (await api<{ notes: Note[] }>("api/notes?state=all")).notes;
const noteById = async (id: string) => (await notes()).find((n) => n.id === id);

/** Gives the page a window of this width, and waits until it rendered twice. */
async function setWidth(width: number) {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
}

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("notes", "notes", "/tmp");
  for (const [id, conversation] of [
    ["work", workSession],
    ["old", oldSession],
  ] as const)
    await session.agent(id, workspace, {
      folder: "/tmp",
      continue: conversation,
      transcript: { agent: "claude", configDir: CLAUDE_DIR },
    });
  const transcripts = join(CLAUDE_DIR, "projects", "-tmp");
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(join(transcripts, `${workSession}.jsonl`), WORK.join(""));
  await Bun.write(join(transcripts, `${oldSession}.jsonl`), OLD.join(""));
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  origin = dashboard.url.origin;
  await waitFor(async () => {
    const view = await api<AgentsJson>("api/agents");
    const agents = view.groups.flatMap((g) => g.agents);
    return ["work", "old"].every(
      (id) => agents.find((a) => a.agentId === id)?.session?.agent === "claude",
    );
  }, "the agents");
  ({
    note: { id: plan },
  } = await api<{ note: Note }>("api/notes", {
    body: PLAN,
    labels: ["relay"],
    sources: [{ link: `ama:local:work#${RELAY}`, what: "reply at 08:00" }],
  }));
  await api("api/notes", { body: "# Groceries\n\nMilk\n" });
  await api("api/notes", {
    body: "# Keep the old answer\n",
    sources: [
      { link: `ama:local:old#${addressOf(OLD, 1)}`, what: "reply at 08:00" },
    ],
  });
  await session.ama(["agent", "close", "old"]);
  await waitFor(async () => {
    const { entries } = await api<{ entries: ClosedAgentJson[] }>("api/closed");
    closedPage = entries.find((e) => e.name === "old")?.conversation ?? "";
    return closedPage !== "";
  }, "the closed agent");
  await startChrome(join(session.dir, "chrome"), origin);
  await setWidth(1400);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

const entryOf = (address: string) =>
  `document.querySelector('#entries > .entry[data-block="${address}"]')`;
const keyOf = (address: string) =>
  js<string>(`${entryOf(address)}.dataset.key`);
/** The note element of the note with the ID `id`. */
const noteEl = (id: string) =>
  `document.querySelector('.mnote[data-key="note:${id}"]')`;
const FIELD = `document.querySelector("textarea.note-src")`;
/** The text of the point's node, and whether a note holds it. */
const POINT = `(() => { const s = getSelection(); const node = s.focusNode; const el = node instanceof Element ? node : node?.parentElement; return { text: node instanceof Text ? node.data : "", inNote: !!el?.closest(".mnote"), link: el?.closest("a")?.textContent ?? null }; })()`;
const point = () =>
  js<{ text: string; inNote: boolean; link: string | null }>(POINT);
/** The text after the cursor in its node. */
const AFTER_POINT = `(() => { const s = getSelection(); return s.focusNode instanceof Text ? s.focusNode.data.slice(s.focusOffset) : null; })()`;
/** The texts that the page highlights as noted. */
const NOTED = `[...(CSS.highlights.get("ama-noted") ?? [])].map((r) => r.toString())`;
/** Whether the palette is open and asks for `placeholder`. */
const asks = (placeholder: string) =>
  `document.getElementById("palette").open && document.getElementById("palette-input").placeholder === ${JSON.stringify(placeholder)}`;
/** Whether a confirmation dialog is open, one that says `text` when given. */
const confirming = (text = "") =>
  `[...document.querySelectorAll("dialog.confirm")].some((d) => d.open && d.textContent.includes(${JSON.stringify(text)}))`;

/** A note's ⋯ menu, on both pages, for an active note. */
const MENU = [
  "Edit",
  "Mark it done",
  "Labels…",
  "Go to its block",
  "Open its file in $EDITOR",
  "Delete…",
];
const menuLabels = () =>
  js<string[]>(
    `[...document.querySelectorAll(".menu .menu-item .label")].map((l) => l.textContent)`,
  );
/** Opens the ⋯ menu of the note element that `note` finds, and picks the item `label`. */
async function pickFromMenu(note: string, label: string) {
  // A mouse's press first: the margin picks its note on mousedown.
  await js(`(() => {
    const button = ${note}.querySelector('button[data-act="more"]');
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    button.click();
  })()`);
  await until(`document.querySelector(".menu") !== null`);
  expect(await menuLabels()).toEqual(MENU);
  await js(
    `[...document.querySelectorAll(".menu .menu-item")].find((b) => b.querySelector(".label").textContent === ${JSON.stringify(label)}).click()`,
  );
}

/** Selects the conversation's block at `address`, with the keys in the blocks. */
async function selectBlock(address: string) {
  const key = await keyOf(address);
  await press("M->");
  for (let i = 0; i < 12 && (await selected())[0] !== key; i++)
    await press("p");
  expect(await selected()).toEqual([key]);
}

test("a conversation shows each note beside its block, right of the column in a wide window", async () => {
  await load(new URL("/agents/local/work", base).href);
  await until(`!!${noteEl(plan)}`);
  expect(
    await js<string | undefined>(
      `${noteEl(plan)}.closest(".entry")?.dataset.block`,
    ),
  ).toBe(RELAY);
  await until(
    `document.querySelector(".buffer").classList.contains("with-margin")`,
  );
  // The note stands right of the reply's text, and the entry holds it.
  const box = await js<{
    text: number;
    note: number;
    bottom: number;
    entry: number;
  }>(`(() => {
    const entry = ${entryOf(RELAY)};
    const text = entry.querySelector(".markdown").getBoundingClientRect();
    const note = ${noteEl(plan)}.getBoundingClientRect();
    return { text: text.right, note: note.left, bottom: note.bottom, entry: entry.getBoundingClientRect().bottom };
  })()`);
  expect(box.note).toBeGreaterThanOrEqual(box.text);
  expect(box.entry).toBeGreaterThanOrEqual(box.bottom);
  expect(await js<string>(`document.getElementById("notes").textContent`)).toBe(
    "1 note",
  );
  // The note renders its text: its title, its link, and its boxes.
  expect(
    await js<string>(`${noteEl(plan)}.querySelector("h1").textContent`),
  ).toBe("Relay plan");
  expect(
    await js<number>(
      `${noteEl(plan)}.querySelectorAll("li.task > input[type=checkbox]").length`,
    ),
  ).toBe(2);
});

test("s-f steps into the note beside the selected block, TAB goes to its link, and ESC goes back to the block", async () => {
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
  await selectBlock(RELAY);
  const key = await keyOf(RELAY);
  await press("s-f");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  expect((await point()).inNote).toBe(true);
  expect(await selected()).toEqual([key, `note:${plan}`]);
  await press("TAB");
  await until(`${JSON.stringify(POINT)} && (${POINT}).link === "the RFC"`);
  await press("ESC");
  await until(`!${noteEl(plan)}.classList.contains("selected")`);
  expect(await selected()).toEqual([key]);
  expect((await point()).inNote).toBe(false);
  // s-b goes back too.
  await press("s-f");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  await press("s-b");
  await until(`!${noteEl(plan)}.classList.contains("selected")`);
  expect(await selected()).toEqual([key]);
});

test("C-' jumps from a block into a note's text and back, and from a note's edit, which keeps the note marked", async () => {
  // "Ping" shows only in the plan beside the relay's reply, and "harness"
  // only in the reply on the tests.
  await press("C-'");
  await type("Ping");
  await press("RET");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  expect((await point()).text).toContain("Ping the team");
  await press("C-'");
  await type("harness");
  await press("RET");
  await until(`!${noteEl(plan)}.classList.contains("selected")`);
  expect(await selected()).toEqual([await keyOf(TESTS)]);
  expect((await point()).text).toContain("harness");
  await selectBlock(RELAY);
  await press("s-f");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  await press("e");
  await until(`document.activeElement === ${FIELD}`);
  await press("C-'");
  await type("Ping");
  await press("RET");
  expect(
    await js<string>(
      `${FIELD}.value.slice(${FIELD}.selectionStart, ${FIELD}.selectionStart + 4)`,
    ),
  ).toBe("Ping");
  expect(
    await js<boolean>(`${noteEl(plan)}.classList.contains("selected")`),
  ).toBe(true);
  // A jump out of the edit ends it.
  await press("C-'");
  await type("harness");
  await press("RET");
  await until(`!${FIELD}`);
  expect(await selected()).toEqual([await keyOf(TESTS)]);
  await selectBlock(RELAY);
});

test("x marks the note done and active again, and C-c C-c checks the box on the cursor's line", async () => {
  await press("s-f");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  await press("x");
  await waitFor(async () => (await noteById(plan))?.done === true, "done");
  await until(`${noteEl(plan)}.classList.contains("is-done")`);
  await press("x");
  await waitFor(async () => (await noteById(plan))?.done === false, "active");
  for (let i = 0; i < 8 && !(await point()).text.includes("Write"); i++)
    await press("C-n");
  expect((await point()).text).toContain("Write the ticket");
  // The arrows move the cursor in the note's text too, as in a block's.
  await press("<down>");
  const below = await point();
  expect(below.inNote).toBe(true);
  expect(below.text).toContain("Ping the team");
  await press("<up>");
  expect((await point()).text).toContain("Write the ticket");
  await press("C-c C-c");
  await waitFor(
    async () =>
      !!(await noteById(plan))?.body.includes("- [x] Write the ticket"),
    "the checked box",
  );
  await until(
    `${noteEl(plan)}.querySelector("li.task > input").checked === true`,
  );
});

test("k in a note beside its block asks to delete the note, not to close the agent", async () => {
  await press("k");
  await until(confirming("Relay plan"));
  expect(
    await js<boolean>(`document.getElementById("close-dialog").open`),
  ).toBe(false);
  await press("n");
  await until(`!${confirming()}`);
  expect(await noteById(plan)).toBeDefined();
});

test("e edits the note at the cursor, it saves as you type, and ESC renders it with the cursor in place", async () => {
  await press("e");
  await until(`document.activeElement === ${FIELD}`);
  // The caret stands on the line of the cursor.
  const caret = await js<string>(
    `(() => { const f = ${FIELD}; const at = f.selectionStart; return f.value.slice(f.value.lastIndexOf("\\n", at - 1) + 1, f.value.indexOf("\\n", at)); })()`,
  );
  expect(caret).toBe("- [x] Write the ticket");
  await press("C-e");
  await type(" now");
  await waitFor(
    async () => !!(await noteById(plan))?.body.includes("Write the ticket now"),
    "the saved edit",
  );
  await press("ESC");
  await until(`!${FIELD}`);
  // The keys stay in the note, with the point where the caret stood.
  expect(
    await js<boolean>(`${noteEl(plan)}.classList.contains("selected")`),
  ).toBe(true);
  const at = await point();
  expect(at.inNote).toBe(true);
  expect(at.text).toContain("Write the ticket now");
});

test("an edit keeps a change from elsewhere in the meantime, with the addition at its end", async () => {
  await press("e");
  await until(`document.activeElement === ${FIELD}`);
  await type("!");
  await api(`api/notes/${plan}`, {
    action: "append",
    text: "From the agent.",
    sources: [],
  });
  await waitFor(async () => {
    const body = (await noteById(plan))?.body ?? "";
    return body.includes("now!") && body.trimEnd().endsWith("From the agent.");
  }, "both changes");
  await until(`${FIELD}.value.trimEnd().endsWith("From the agent.")`);
  await press("ESC");
  await until(`!${FIELD}`);
});

test("a change of the same text elsewhere asks at ESC, and the other text, once taken, stays through the next edit", async () => {
  await press("e");
  await until(`document.activeElement === ${FIELD}`);
  const before = await noteById(plan);
  if (!before) throw new Error("no note");
  // One key, the change elsewhere, and ESC, well within the field's pause.
  await type("?");
  const other = before.body.replace("The relay waits.", "The relay goes.");
  await api(`api/notes/${plan}`, {
    action: "edit",
    rev: before.rev,
    body: other,
  });
  await press("ESC");
  await until(`document.getElementById("palette").open`);
  await type("take the other");
  await press("RET");
  await until(`!document.getElementById("palette").open`);
  await press("e");
  await until(`document.activeElement === ${FIELD}`);
  expect(await js<string>(`${FIELD}.value`)).toBe(other);
  await press("ESC");
  await until(`!${FIELD}`);
  await Bun.sleep(300);
  expect((await noteById(plan))?.body).toBe(other);
});

test("N writes a note that marks the selected text, and the block highlights the text", async () => {
  await press("ESC");
  await until(`!document.querySelector(".mnote.selected")`);
  await selectBlock(TESTS);
  // The first text of the block, so the offset in it is the offset in the block's text.
  const at = await js<number>(`(() => {
    const walker = document.createTreeWalker(${entryOf(TESTS)}.querySelector(".markdown"), NodeFilter.SHOW_TEXT);
    const node = walker.nextNode();
    const at = node.data.indexOf("the fake harness");
    getSelection().setBaseAndExtent(node, at, node, at + "the fake harness".length);
    return at;
  })()`);
  const before = (await notes()).length;
  await press("N");
  await until(`document.activeElement === ${FIELD}`);
  // No quote: the highlight shows the text.
  expect(await js<string>(`${FIELD}.value`)).toBe("");
  expect(
    await js<string | undefined>(`${FIELD}.closest(".entry")?.dataset.block`),
  ).toBe(TESTS);
  await type("Check it.");
  await press("ESC");
  await until(`!${FIELD}`);
  await waitFor(async () => {
    const all = await notes();
    const made = all.find((n) => n.body.includes("Check it."));
    marked = made?.id ?? "";
    return (
      all.length === before + 1 &&
      made?.body === "Check it." &&
      made.sources[0]?.link === `ama:local:work#${TESTS}` &&
      made.sources[0]?.agent === "work" &&
      made.sources[0]?.range?.join() === `${at},${at + 16}`
    );
  }, "the new note");
  await until(`${NOTED}.join() === "the fake harness"`);
  expect(await js<string>(`document.getElementById("notes").textContent`)).toBe(
    "2 notes",
  );
});

test("N without selected text starts an empty note, which goes again when it stays empty", async () => {
  await press("ESC");
  await until(`!document.querySelector(".mnote.selected")`);
  const before = (await notes()).length;
  await selectBlock(addressOf(WORK, 5));
  await press("N");
  await until(`document.activeElement === ${FIELD}`);
  expect(await js<string>(`${FIELD}.value`)).toBe("");
  await waitFor(async () => (await notes()).length === before + 1, "the note");
  await press("ESC");
  await until(`!${FIELD}`);
  await waitFor(
    async () => (await notes()).length === before,
    "the empty note gone",
  );
  await until(`!${entryOf(addressOf(WORK, 5))}.querySelector(".mnote")`);
});

test("with emacs-selection, C-c n n starts no copy but a note on the selected text", async () => {
  // The session has no config file: the check writes one, and then the default.
  const file = join(session.dir, "config.yaml");
  const savedSetting = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").emacsSelection`,
    );
  await Bun.write(file, "emacs-selection: true\n");
  try {
    await waitFor(
      async () => (await savedSetting()) === true,
      "the page with emacs-selection",
    );
    const done = addressOf(WORK, 5);
    await selectBlock(done);
    await js(`(() => {
      const node = document.createTreeWalker(${entryOf(done)}.querySelector(".markdown"), NodeFilter.SHOW_TEXT).nextNode();
      getSelection().setBaseAndExtent(node, 0, node, 4);
      return true;
    })()`);
    await press("C-c n n");
    await until(`document.activeElement === ${FIELD}`);
    expect(
      await js<string | undefined>(`${FIELD}.closest(".entry")?.dataset.block`),
    ).toBe(done);
    await type("Done how?");
    await press("ESC");
    await until(`!${FIELD}`);
    let made: Note | undefined;
    await waitFor(async () => {
      made = (await notes()).find((n) => n.body === "Done how?");
      return made?.sources[0]?.range?.join() === "0,4";
    }, "the note on Done");
    await until(`${NOTED}.includes("Done")`);
    await api(`api/notes/${made?.id}`, { action: "delete" });
    await until(`!${entryOf(done)}.querySelector(".mnote")`);
  } finally {
    await Bun.write(file, "emacs-selection: false\n");
  }
  await waitFor(
    async () => (await savedSetting()) === false,
    "the page without emacs-selection",
  );
});

test("C-c n b hides the notes, and a block with one says so under its time", async () => {
  await press("ESC");
  await press("C-c n b");
  await until(`!document.querySelector(".mnote")`);
  expect(
    await js<boolean>(
      `document.querySelector(".buffer").classList.contains("with-margin")`,
    ),
  ).toBe(false);
  expect(
    await js<string | null>(
      `${entryOf(RELAY)}.querySelector(".head > .noted")?.textContent ?? null`,
    ),
  ).toBe("noted");
  await press("C-c n b");
  await until(`!!${noteEl(plan)}`);
  expect(await js<boolean>(`!!document.querySelector(".head > .noted")`)).toBe(
    false,
  );
});

test("C-c n l lists the conversation's notes, and a pick steps into its note", async () => {
  await press("C-c n l");
  await until(`document.getElementById("palette").open`);
  const labels = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.textContent)`,
  );
  expect(labels.some((l) => l.startsWith("Relay plan"))).toBe(true);
  await type("relay plan");
  await press("RET");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  await press("ESC");
  await until(`!${noteEl(plan)}.classList.contains("selected")`);
});

test("a pick of C-c n l far above scrolls to its note, and C-l there recenters the cursor's line", async () => {
  // Tall blocks, so that the note's block lies far above the bottom.
  await js(`(() => {
    const style = document.createElement("style");
    style.id = "tall-blocks";
    style.textContent = "#entries > .entry { min-height: 1500px }";
    document.head.append(style);
    const view = document.querySelector(".buffer");
    view.scrollTop = view.scrollHeight;
  })()`);
  /** The middle of the cursor's line, as a share of the window's height. */
  const pointAt = () =>
    js<number>(`(() => {
      const s = getSelection();
      const r = document.createRange();
      r.setStart(s.focusNode, s.focusOffset);
      r.setEnd(s.focusNode, Math.min(s.focusOffset + 1, s.focusNode.length));
      const box = r.getBoundingClientRect();
      return (box.top + box.bottom) / 2 / innerHeight;
    })()`);
  await press("C-c n l");
  await until(`document.getElementById("palette").open`);
  await type("relay plan");
  await press("RET");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  // The note's block holds the selection, and the cursor shows near the top.
  expect(await selected()).toEqual([await keyOf(RELAY), `note:${plan}`]);
  const shown = await pointAt();
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThan(0.4);
  await press("C-l");
  expect(Math.abs((await pointAt()) - 0.45)).toBeLessThan(0.15);
  await press("ESC");
  await until(`!${noteEl(plan)}.classList.contains("selected")`);
  await js(`document.getElementById("tall-blocks").remove()`);
});

test("the C-c n keys work in the prompt box too", async () => {
  // From the top: the last block holds the cursor at its end, where M->
  // would go on into the prompt box.
  const relay = await keyOf(RELAY);
  await press("M-<");
  for (let i = 0; i < 6 && (await selected())[0] !== relay; i++)
    await press("n");
  expect(await selected()).toEqual([relay]);
  const BOX = `document.querySelector("#dock textarea")`;
  await js(`${BOX}.focus()`);
  await until(`document.activeElement === ${BOX}`);
  await press("C-c n b");
  await until(`!document.querySelector(".mnote")`);
  await press("C-c n b");
  await until(`!!${noteEl(plan)}`);
  // The keys go from the box into the note beside the selected block.
  await press("C-c n o");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  expect(await js<boolean>(`document.activeElement === ${BOX}`)).toBe(false);
  await press("ESC");
  await until(`!${noteEl(plan)}.classList.contains("selected")`);
});

test("in a note beside its block, w l copies its link, w < its quote, and w > puts the quote into the prompt box, where C-c n i inserts a note's link", async () => {
  const BOX = `document.querySelector("#dock textarea")`;
  await selectBlock(RELAY);
  await press("C-c n o");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  const body = ((await noteById(plan))?.body ?? "").replace(/\n+$/, "");
  const quote = `From [Relay plan](ama:note:${plan}):\n\n\`\`\`quote\n${body}\n\`\`\`\n\n`;
  await js(`navigator.clipboard.writeText("")`);
  await press("w l");
  await untilClipboard(`[Relay plan](ama:note:${plan})`);
  await press("w <");
  await untilClipboard(quote);
  await press("w >");
  await until(`${BOX}.value.includes(${JSON.stringify(quote.trim())})`);
  await press("ESC");
  await until(`!${noteEl(plan)}.classList.contains("selected")`);
  // C-c n i in the box lists the notes, and inserts the picked one's link.
  await js(`${BOX}.focus()`);
  await until(`document.activeElement === ${BOX}`);
  await press("C-c n i");
  await until(asks("Insert links to notes"));
  await type("Groceries");
  await press("RET");
  await until(`/\\[Groceries\\]\\(ama:note:[a-z0-9-]+\\)$/.test(${BOX}.value)`);
  await js(`(() => { ${BOX}.select(); document.execCommand("delete"); })()`);
  await until(`${BOX}.value === ""`);
  // Out of the box, to the last prompt.
  await press("M-p");
  await until(`document.activeElement !== ${BOX}`);
});

test("M-. in a note goes to the text that it marks, and M-, back to the same place in the note", async () => {
  await selectBlock(TESTS);
  await press("C-c n o");
  await until(`${noteEl(marked)}.classList.contains("selected")`);
  await press("C-f");
  await press("C-f");
  const there = await js<string | null>(AFTER_POINT);
  expect(there).toBe("eck it.");
  await press("M-.");
  await until(`!document.querySelector(".mnote.selected")`);
  expect(await js<string | null>(AFTER_POINT)).toStartWith("the fake harness");
  expect(await selected()).toEqual([await keyOf(TESTS)]);
  await press("M-,");
  await until(`${noteEl(marked)}.classList.contains("selected")`);
  expect(await js<string | null>(AFTER_POINT)).toBe(there);
  expect((await point()).inNote).toBe(true);
  await press("ESC");
  await until(`!${noteEl(marked)}.classList.contains("selected")`);
});

test("C-c n o and s-f in marked text step into the note that marks it, and elsewhere into the first note, and the pointer over marked text lights its note", async () => {
  const text = await js<string>(
    `${entryOf(TESTS)}.querySelector(".markdown").textContent`,
  );
  const at = text.indexOf("one by one");
  const {
    note: { id: second },
  } = await api<{ note: Note }>("api/notes", {
    body: "One at a time\n",
    sources: [
      {
        link: `ama:local:work#${TESTS}`,
        what: "reply at 07:00",
        range: [at, at + "one by one".length],
      },
    ],
  });
  await until(`!!${noteEl(second)}`);
  /** Puts the cursor `offset` characters into the block's text, which one text node holds. */
  const cursorAt = (offset: number) =>
    js(`(() => {
      const node = document.createTreeWalker(${entryOf(TESTS)}.querySelector(".markdown"), NodeFilter.SHOW_TEXT).nextNode();
      getSelection().collapse(node, ${offset});
      return true;
    })()`);
  const into = async (offset: number, key: string, id: string) => {
    await selectBlock(TESTS);
    await cursorAt(offset);
    await press(key);
    await until(`${noteEl(id)}.classList.contains("selected")`);
    await press("ESC");
    await until(`!${noteEl(id)}.classList.contains("selected")`);
  };
  await into(at + 4, "C-c n o", second);
  await into(at + 4, "s-f", second);
  await into(text.indexOf("the fake harness") + 4, "C-c n o", marked);
  // Outside the marked texts: the first note beside the block.
  await into(0, "C-c n o", marked);
  /** Moves the pointer onto the character `offset` of the block's text, or else onto the block's head. */
  const hover = async (offset?: number) => {
    const { x, y } = await js<{ x: number; y: number }>(`(() => {
      const entry = ${entryOf(TESTS)};
      let box = entry.querySelector(".head").getBoundingClientRect();
      if (${offset ?? -1} >= 0) {
        const node = document.createTreeWalker(entry.querySelector(".markdown"), NodeFilter.SHOW_TEXT).nextNode();
        const r = document.createRange();
        r.setStart(node, ${offset ?? 0});
        r.setEnd(node, ${(offset ?? 0) + 1});
        box = r.getBoundingClientRect();
      }
      return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
    })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  };
  const lit = (id: string) => `${noteEl(id)}.classList.contains("lit")`;
  await hover(at + 4);
  await until(`${lit(second)} && !${lit(marked)}`);
  await hover(text.indexOf("the fake harness") + 4);
  await until(`${lit(marked)} && !${lit(second)}`);
  await hover();
  await until(`!${lit(marked)} && !${lit(second)}`);
  await api(`api/notes/${second}`, { action: "delete" });
  await until(`!${noteEl(second)}`);
});

test("a note's ⋯ beside its block holds its actions, and Edit edits it", async () => {
  // The ⋯ stands for the buttons: no edit button is left.
  expect(
    await js<boolean>(`!!${noteEl(plan)}.querySelector('[data-act="edit"]')`),
  ).toBe(false);
  await pickFromMenu(noteEl(plan), "Edit");
  await until(`document.activeElement === ${FIELD}`);
  await press("ESC");
  await until(`!${FIELD}`);
});

test("in a narrow window, a note stands under its block's text", async () => {
  await setWidth(820);
  await until(
    `!document.querySelector(".buffer").classList.contains("with-margin")`,
  );
  const box = await js<{ text: number; note: number }>(`(() => {
    const entry = ${entryOf(RELAY)};
    return {
      text: entry.querySelector(".markdown").getBoundingClientRect().bottom,
      note: ${noteEl(plan)}.getBoundingClientRect().top,
    };
  })()`);
  expect(box.note).toBeGreaterThanOrEqual(box.text);
  await setWidth(1400);
  await until(
    `document.querySelector(".buffer").classList.contains("with-margin")`,
  );
});

test("j in a note beside its block shows the note on the notes page, and back the cursor is in the note again", async () => {
  await selectBlock(RELAY);
  await press("C-c n o");
  await until(`${noteEl(plan)}.classList.contains("selected")`);
  await press("C-f");
  await press("C-f");
  const there = await js<string | null>(AFTER_POINT);
  await press("j");
  await until(`location.pathname === "/old-notes"`);
  await until(
    `document.querySelector(".np-note.selected")?.dataset.key.endsWith("|${plan}")`,
  );
  // Back, as M-← in the app.
  await js("history.back()");
  await until(`location.pathname === "/agents/local/work"`);
  await until(`${noteEl(plan)}?.classList.contains("selected")`);
  expect((await point()).inNote).toBe(true);
  expect(await js<string | null>(AFTER_POINT)).toBe(there);
});

test("a closed agent's conversation shows its notes too", async () => {
  await load(new URL(closedPage, base).href);
  await until(
    `[...document.querySelectorAll(".mnote h1")].some((h) => h.textContent === "Keep the old answer")`,
  );
});

test("the notes page lists every note in groups, and RET edits the note at the cursor", async () => {
  await load(new URL("/old-notes", base).href);
  // The plan, the quote that N wrote, the old agent's note, and the groceries.
  await until(`document.querySelectorAll(".np-note").length === 4`);
  const groups = await js<string[]>(
    `[...document.querySelectorAll(".np-group .title")].map((g) => g.textContent)`,
  );
  expect(groups.length).toBe(3);
  // The first note, below its group's heading, and RET in its text.
  for (
    let i = 0;
    i < 4 &&
    !(await js<boolean>(`!!document.querySelector(".np-note.selected")`));
    i++
  )
    await press("n");
  await until(`!!document.querySelector(".np-note.selected")`);
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  const id = await js<string>(
    `document.querySelector(".np-note.selected").dataset.key.split("|").at(-1)`,
  );
  await press("M->");
  await type("More.");
  await waitFor(
    async () => !!(await noteById(id))?.body.includes("More."),
    "the edit",
  );
  await press("ESC");
  await until(`!${FIELD}`);
});

test("C-' on the notes page jumps into a note's text, and from a note's edit into another note", async () => {
  const selectedHas = (text: string) =>
    `!!document.querySelector(".np-note.selected")?.textContent.includes(${JSON.stringify(text)})`;
  await press("C-'");
  await type("Ping");
  await press("RET");
  await until(selectedHas("Ping the team"));
  expect((await point()).text).toContain("Ping the team");
  await press("e");
  await until(`document.activeElement === ${FIELD}`);
  await press("C-'");
  await type("Milk");
  await press("RET");
  await until(`!${FIELD}`);
  await until(selectedHas("Milk"));
  expect((await point()).text).toContain("Milk");
});

const headings = () =>
  js<string[]>(
    `[...document.querySelectorAll(".np-group .title")].map((g) => g.textContent)`,
  );

test("A adds a section with its first note, and a adds a note to the section at the cursor", async () => {
  await press("A");
  await until(asks("The new section's name"));
  await type("Ideas");
  await press("RET");
  await until(asks("The new note's title"));
  await type("Fresh note");
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  expect(await js<string>(`${FIELD}.value`)).toBe("# Fresh note\n\n");
  await type("Body");
  await waitFor(
    async () =>
      (await notes()).some(
        (n) => n.section === "Ideas" && n.body === "# Fresh note\n\nBody",
      ),
    "the section's first note",
  );
  await press("ESC");
  await until(`!${FIELD}`);
  expect(await headings()).toContain("Ideas");
  await press("a");
  await until(asks("The new note's title"));
  await type("Second");
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  await press("ESC");
  await until(`!${FIELD}`);
  await waitFor(
    async () =>
      (await notes()).filter((n) => n.section === "Ideas").length === 2,
    "the section's second note",
  );
  await until(
    `document.querySelectorAll('.np-note[data-group="n:Ideas"]').length === 2`,
  );
});

test("a note deleted elsewhere during its edit keeps its field on the notes page", async () => {
  const before = (await notes()).length;
  await press("a");
  await until(asks("The new note's title"));
  await type("Doomed");
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  let doomed: Note | undefined;
  await waitFor(async () => {
    doomed = (await notes()).find((n) => n.body.startsWith("# Doomed"));
    return !!doomed;
  }, "the new note");
  await api(`api/notes/${doomed?.id}`, { action: "delete" });
  await until(
    `document.getElementById("echo").textContent.includes("deleted elsewhere")`,
  );
  // The field stays, with the focus, and takes more keys.
  await type("still here");
  expect(await js<string>(`${FIELD}.value`)).toBe("# Doomed\n\nstill here");
  expect(await js<boolean>(`document.activeElement === ${FIELD}`)).toBe(true);
  await press("ESC");
  await until(`!${FIELD}`);
  expect((await notes()).length).toBe(before);
});

test("a note's head stands on its title's row, and its ⋯ holds its actions", async () => {
  const groceries = (await notes()).find((n) =>
    n.body.startsWith("# Groceries"),
  );
  const el = `document.querySelector('.np-note[data-key$="|${groceries?.id}"]')`;
  const rows = await js<{ meta: number; title: number; text: string }>(`(() => {
    const meta = ${el}.querySelector(".np-meta");
    const m = meta.getBoundingClientRect();
    const t = ${el}.querySelector(".note-md .ln").getBoundingClientRect();
    return { meta: m.top + m.height / 2, title: t.top + t.height / 2, text: meta.textContent };
  })()`);
  expect(Math.abs(rows.meta - rows.title)).toBeLessThan(3);
  expect(rows.text).not.toContain("conversation");
  await pickFromMenu(el, "Edit");
  await until(`document.activeElement === ${FIELD}`);
  expect(await js<string>(`${FIELD}.value`)).toStartWith("# Groceries");
  await press("ESC");
  await until(`!${FIELD}`);
});

test("the cursor moves onto a section's heading, and RET there renames the section", async () => {
  await press("M-<");
  for (
    let i = 0;
    i < 30 &&
    !(await js<boolean>(
      `!!document.querySelector('.np-group.selected[data-key="g|n:Ideas"]')`,
    ));
    i++
  )
    await press("C-n");
  expect((await point()).text).toBe("Ideas");
  await press("RET");
  await until(asks("The new name of the section Ideas"));
  await type("Plans");
  await press("RET");
  await waitFor(
    async () =>
      (await notes()).filter((n) => n.section === "Plans").length === 2,
    "the renamed section",
  );
  await until(
    `!!document.querySelector('.np-group.selected[data-key="g|n:Plans"]')`,
  );
  expect(await headings()).not.toContain("Ideas");
  // A conversation's section has its agent's name.
  await press("M-<");
  for (
    let i = 0;
    i < 30 &&
    !(await js<boolean>(
      `!!document.querySelector('.np-group.selected[data-key^="g|c:"]')`,
    ));
    i++
  )
    await press("n");
  await press("RET");
  await until(
    `document.getElementById("echo").textContent.includes("agent's name")`,
  );
});

test("k on a section's heading asks to delete the notes that the section lists, and y deletes them", async () => {
  for (const title of ["One", "Two"])
    await api("api/notes", { body: `# ${title}\n`, section: "Scratch" });
  const SCRATCH = `document.querySelector('.np-group[data-key="g|n:Scratch"]')`;
  await until(`!!${SCRATCH}`);
  await press("M-<");
  for (
    let i = 0;
    i < 30 && !(await js<boolean>(`${SCRATCH}.classList.contains("selected")`));
    i++
  )
    await press("n");
  const question = () =>
    js<string>(
      `[...document.querySelectorAll("dialog.confirm")].find((d) => d.open)?.querySelector("strong").textContent ?? ""`,
    );
  await press("k");
  await until(confirming("Scratch"));
  expect(await question()).toBe("Delete the section's 2 notes?");
  await press("n");
  await until(`!${confirming()}`);
  expect((await notes()).filter((n) => n.section === "Scratch")).toHaveLength(
    2,
  );
  await press("k");
  await until(confirming("Scratch"));
  await press("y");
  await waitFor(
    async () => !(await notes()).some((n) => n.section === "Scratch"),
    "the section's notes gone",
  );
  await until(`!${SCRATCH}`);
});

test("← and → fold and unfold a group on its heading, and elsewhere move the cursor", async () => {
  const HEADING = `document.querySelector(".np-group.selected")`;
  await press("M-<");
  await until(`!!${HEADING}`);
  await press("<left>");
  await until(`${HEADING}?.classList.contains("folded")`);
  await press("<right>");
  await until(`${HEADING}?.classList.contains("folded") === false`);
  // On an open heading, → moves the cursor: the heading keeps the selection.
  await press("<right>");
  expect(await js<boolean>(`${HEADING}?.classList.contains("folded")`)).toBe(
    false,
  );
  await press("n");
  await until(`!!document.querySelector(".np-note.selected")`);
  const start = await js<string>(AFTER_POINT);
  await press("<right>");
  expect(await js<string>(AFTER_POINT)).toBe(start.slice(1));
  await press("<left>");
  expect(await js<string>(AFTER_POINT)).toBe(start);
});

test("↑ and ↓ stop once on a heading whose row holds several parts", async () => {
  // The slides of the fold before end first, so each row is in its place.
  await js("document.getAnimations().forEach((a) => a.finish())");
  const SELECTED = `document.querySelector(".np-doc .selected")?.dataset.key ?? ""`;
  const items = await js<string[]>(
    `[...document.querySelectorAll(".np-doc [data-key]")].map((e) => e.dataset.key)`,
  );
  // A conversation's heading: the agent's name, and its workspace and machine.
  const heading = "g|c:local:work";
  const at = items.indexOf(heading);
  const [above, below] = [items[at - 1], items[at + 1]];
  expect(above?.startsWith("c:local:old|")).toBe(true);
  await press("M-<");
  for (let i = 0; i < 30 && (await js<string>(SELECTED)) !== below; i++)
    await press("n");
  const stops: string[] = [];
  for (const key of ["<up>", "<up>", "<down>", "<down>"]) {
    await press(key);
    stops.push(await js<string>(SELECTED));
  }
  expect(stops).toEqual([heading, above, heading, below] as string[]);
});

test("a note link shows its note on the notes page, which says which notes link it, and C-c n i in a note's edit inserts a link", async () => {
  const {
    note: { id: linker },
  } = await api<{ note: Note }>("api/notes", {
    body: `# Linker\n\nSee [the plan](ama:note:${plan}).\n`,
    section: "Links",
  });
  await load(new URL("/old-notes", base).href);
  const NOTE = (id: string) =>
    `document.querySelector('.np-note[data-key$="|${id}"]')`;
  await until(
    `${NOTE(plan)}?.querySelector(".note-backlinks a")?.textContent === "Linker"`,
  );
  // A click on the link shows the note that it links, and one on the line
  // under that note the note that links it.
  await js(`${NOTE(linker)}.querySelector("a[data-note]").click()`);
  await until(`${NOTE(plan)}.classList.contains("selected")`);
  await js(`${NOTE(plan)}.querySelector(".note-backlinks a").click()`);
  await until(`${NOTE(linker)}.classList.contains("selected")`);
  // RET on the link at the cursor follows it too.
  await press("TAB");
  expect((await point()).link).toBe("the plan");
  await press("RET");
  await until(`${NOTE(plan)}.classList.contains("selected")`);
  await js(`navigator.clipboard.writeText("")`);
  await press("w l");
  await untilClipboard(`[Relay plan](ama:note:${plan})`);
  // In the edit, C-c n i inserts the picked note's link at the cursor.
  await js(`${NOTE(plan)}.querySelector(".note-backlinks a").click()`);
  await until(`${NOTE(linker)}.classList.contains("selected")`);
  await press("e");
  await until(`!!${FIELD}`);
  await press("M->");
  await press("C-c n i");
  await until(asks("Insert links to notes"));
  await type("Groceries");
  await press("RET");
  await until(
    `/\\[Groceries\\]\\(ama:note:[a-z0-9-]+\\)/.test(${FIELD}.value)`,
  );
  await press("ESC");
  await until(`!${FIELD}`);
  const groceries = (await notes()).find((n) =>
    n.body.startsWith("# Groceries"),
  );
  await until(
    `${NOTE(groceries?.id ?? "")}?.querySelector(".note-backlinks a")?.textContent === "Linker"`,
  );
  await api(`api/notes/${linker}`, { action: "delete" });
  await until(`!${NOTE(plan)}.querySelector(".note-backlinks")`);
});

test("M-> puts the cursor at the end of the last note's text", async () => {
  await press("M-<");
  await press("M->");
  const at = await js<{ selected: boolean; rest: string }>(`(() => {
    const s = getSelection();
    const last = [...document.querySelectorAll(".np-note")].at(-1);
    const rest = document.createRange();
    rest.setStart(s.focusNode, s.focusOffset);
    rest.setEndAfter(last.querySelector(".note-md").lastChild);
    return { selected: last.classList.contains("selected"), rest: rest.toString() };
  })()`);
  expect(at.selected).toBe(true);
  expect(at.rest.trim()).toBe("");
});

test("C-c C-n and C-c C-p go from note to note, and M-j jumps to a note, also in a folded group", async () => {
  const selectedKey = () =>
    js<string>(
      `document.querySelector(".np-note.selected, .np-group.selected")?.dataset.key ?? ""`,
    );
  /** Whether the point stands at the start of the selected note's text. */
  const atStart = () =>
    js<boolean>(`(() => {
      const s = getSelection();
      const before = document.createRange();
      before.setStart(document.querySelector(".np-note.selected .note-md"), 0);
      before.setEnd(s.focusNode, s.focusOffset);
      return before.toString().trim() === "";
    })()`);
  await press("M-<");
  await press("C-c C-n");
  const first = await selectedKey();
  expect(first).not.toStartWith("g|");
  expect(await atStart()).toBe(true);
  await press("C-n");
  await press("C-c C-p");
  expect(await selectedKey()).toBe(first);
  expect(await atStart()).toBe(true);
  await press("C-c C-n");
  expect(await selectedKey()).not.toBe(first);

  await press("S-TAB");
  await until(`!document.querySelector(".np-note")`);
  await press("M-j");
  await until(asks("Jump to a group or a note"));
  await type("groceries");
  await press("RET");
  await until(
    `!!document.querySelector(".np-note.selected")?.textContent.includes("Groceries")`,
  );
  expect((await point()).text).toBe("Groceries");
  // On a heading, S-TAB folds all, and unfolds all again.
  await press("M-<");
  await press("S-TAB");
  await press("S-TAB");
  await until(`!document.querySelector(".np-group.folded")`);
});

test("t d, t g, and t s pick in the palette, and / searches the notes", async () => {
  const fresh = (await notes()).find((n) => n.body.startsWith("# Fresh note"));
  if (!fresh) throw new Error("no fresh note");
  await api(`api/notes/${fresh.id}`, { action: "done", done: true });
  const all = (await notes()).length;
  await until(`document.querySelectorAll(".np-note").length === ${all - 1}`);
  const pick = async (keys: string, placeholder: string, typed: string) => {
    await press(keys);
    await until(asks(placeholder));
    await type(typed);
    await press("RET");
    await until(`!document.getElementById("palette").open`);
  };
  await pick("t d", "Show the notes", "done");
  await until(`location.search.includes("state=done")`);
  await until(`document.querySelectorAll(".np-note").length === 1`);
  await pick("t d", "Show the notes", "all");
  await until(`location.search.includes("state=all")`);
  await until(`document.querySelectorAll(".np-note").length === ${all}`);
  // The palette starts on the grouping that shows.
  await press("t g");
  await until(asks("Group by"));
  expect(
    await js<string>(
      `document.querySelector("#palette-list li[aria-selected=true] .label").textContent`,
    ),
  ).toBe("Section");
  await press("C-g");
  await until(`!document.getElementById("palette").open`);
  await pick("t g", "Group by", "label");
  await until(`location.search.includes("group=label")`);
  await pick("t s", "Sort by", "title");
  await until(`location.search.includes("sort=title")`);
  await pick("t g", "Group by", "section");
  await pick("t s", "Sort by", "place");
  await until(
    `!location.search.includes("group=") && !location.search.includes("sort=")`,
  );
  await press("/");
  await type("groceries");
  await until(`document.querySelectorAll(".np-note").length === 1`);
  await press("RET");
  await press("ESC");
});

test("a on a conversation's note adds a note on the conversation, and k deletes it after the dialog", async () => {
  await load(new URL(`/old-notes#note=${plan}`, base).href);
  await until(
    `document.querySelector(".np-note.selected")?.dataset.key.endsWith("|${plan}")`,
  );
  const group = await js<string>(
    `document.querySelector(".np-note.selected").dataset.group`,
  );
  await press("a");
  await until(asks("The new note's title"));
  await type("On the relay");
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  await press("ESC");
  await until(`!${FIELD}`);
  let made: Note | undefined;
  await waitFor(async () => {
    made = (await notes()).find((n) => n.body === "# On the relay\n\n");
    return !!made;
  }, "the note on the conversation");
  const link = (await noteById(plan))?.sources[0]?.link.split("#")[0];
  expect(made?.section).toBe(null);
  expect(made?.sources.map((s) => s.link)).toEqual([link as string]);
  expect(
    await js<string>(
      `document.querySelector(".np-note.selected").dataset.group`,
    ),
  ).toBe(group);
  // k asks first: n keeps the note, and y deletes it.
  await press("k");
  await until(confirming("On the relay"));
  await press("n");
  await until(`!${confirming()}`);
  expect(await noteById(made?.id ?? "")).toBeDefined();
  await press("k");
  await until(confirming("On the relay"));
  await press("y");
  await waitFor(
    async () => !(await noteById(made?.id ?? "")),
    "the deleted note",
  );
});

test("M-. goes from a note on the notes page to its block in its conversation, and M-, back to the same place in the note", async () => {
  await load(new URL(`/old-notes#note=${plan}`, base).href);
  await until(
    `document.querySelector(".np-note.selected")?.dataset.key.endsWith("|${plan}")`,
  );
  await press("C-n");
  await press("C-n");
  await press("C-f");
  const there = await point();
  const after = await js<string | null>(AFTER_POINT);
  await press("M-.");
  await until(`location.pathname === "/agents/local/work"`);
  await until(
    `document.querySelector("#entries > .selected")?.dataset.block === ${JSON.stringify(RELAY)}`,
  );
  await press("M-,");
  await until(`location.pathname === "/old-notes"`);
  await until(
    `document.querySelector(".np-note.selected")?.dataset.key.endsWith("|${plan}")`,
  );
  expect(await point()).toEqual(there);
  expect(await js<string | null>(AFTER_POINT)).toBe(after);
});

test("C-c n s on the overview opens the notes page and asks for a section, also a new one", async () => {
  await load(new URL("/", base).href);
  await until(`!!document.querySelector(".overview")`);
  await press("C-c n s");
  await until(`location.pathname === "/old-notes"`);
  await until(asks("The note's section, or a new section's name"));
  const entries = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.textContent)`,
  );
  expect(entries).toContain("Plans");
  await type("Errands");
  await press("RET");
  await until(asks("The new note's title"));
  await type("From the overview");
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  await press("ESC");
  await waitFor(
    async () =>
      (await notes()).some(
        (n) => n.section === "Errands" && n.body === "# From the overview\n\n",
      ),
    "the note from the overview",
  );
  // An existing section takes the next note.
  await press("C-c n s");
  await until(asks("The note's section, or a new section's name"));
  await type("Plans");
  await press("RET");
  await until(asks("The new note's title"));
  await type("Third idea");
  await press("RET");
  await until(`document.activeElement === ${FIELD}`);
  await press("ESC");
  await waitFor(
    async () =>
      (await notes()).filter((n) => n.section === "Plans").length === 3,
    "the section's third note",
  );
});
