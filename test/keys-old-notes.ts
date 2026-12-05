// Browser check of the Markdown notes (BRIEF.org, "Notes"), whose page is /old-notes
// until the org notes replace them (ORG-NOTES.org, step 5), in headless Chrome. Run
// it with `just keys`.
//
// It starts a session of fake agents (test/fake-session.ts): "work", whose
// Claude conversation the check writes, and "old", which closes. Notes come
// through the API: one on a reply of each, with a link and check boxes, and
// one without a conversation. A conversation no longer shows them: its
// cards show the org notes (test/keys-cards.ts). A note's ⋯ opens its
// actions. The notes page lists every note in groups, with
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
  // The note that N wrote on the text "the fake harness" in earlier checks.
  await api("api/notes", {
    body: "Check it.",
    sources: [
      { link: `ama:local:work#${TESTS}`, what: "reply", range: [18, 34] },
    ],
  });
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

const FIELD = `document.querySelector("textarea.note-src")`;
/** The text of the point's node, and whether a note holds it. */
const POINT = `(() => { const s = getSelection(); const node = s.focusNode; const el = node instanceof Element ? node : node?.parentElement; return { text: node instanceof Text ? node.data : "", inNote: !!el?.closest(".mnote"), link: el?.closest("a")?.textContent ?? null }; })()`;
const point = () =>
  js<{ text: string; inNote: boolean; link: string | null }>(POINT);
/** The text after the cursor in its node. */
const AFTER_POINT = `(() => { const s = getSelection(); return s.focusNode instanceof Text ? s.focusNode.data.slice(s.focusOffset) : null; })()`;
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

test("the notes page lists every note in groups, and RET edits the note at the cursor", async () => {
  await load(new URL("/old-notes", base).href);
  // The plan, the note that N wrote, the old agent's note, and the groceries.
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
