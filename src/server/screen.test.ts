import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Program } from "./programs.ts";
import {
  codexRefusal,
  type Dialog,
  type Row,
  readDialog,
  readScreen,
  type Screen,
} from "./screen.ts";

/** A screen from the live tests: Claude Code 2.1.318, Codex 0.166.0, Pi 1.5.0. */
function fixture(name: string): string {
  return readFileSync(
    join(import.meta.dir, "fixtures/screens", `${name}.ansi`),
    "utf8",
  );
}

function read(name: string): Screen {
  return readScreen(name.split("-")[0] as Program, fixture(name));
}

const box = (text: string): Screen => ({ kind: "box", text });
const row = (text: string, part: Row["part"] = "all"): Screen => ({
  kind: "menu",
  selected: { text, part },
});

test("an empty box, and a box with a dimmed hint or suggestion, read as empty", () => {
  for (const name of [
    "claude-start-empty", // ❯ Try "fix lint errors"
    "claude-box-suggestion", // ❯ add "three" to notes.txt
    "claude-box-cleared", // with "Press Ctrl-C again to exit" below
    "claude-turn-queued", // ❯ Press up to edit queued messages
    "codex-start-empty", // › Ask Codex to do anything
    "codex-turn-queued",
    "codex-esc1", // with "esc again to edit previous message" below
    "codex-stopped-box",
    "pi-start-empty", // only the cursor
    "pi-turn-queued", // under "── Working ──"
  ]) {
    expect([name, read(name)]).toEqual([name, box("")]);
  }
});

test("a box shows typed text, pasted lines, and paste placeholders", () => {
  for (const program of ["claude", "codex", "pi"]) {
    expect(read(`${program}-box-typed`)).toEqual(box("hello"));
    // Herdr ends each line with CRLF. Git keeps the fixtures with LF.
    const crlf = fixture(`${program}-box-typed`).replaceAll("\n", "\r\n");
    expect(readScreen(program as Program, crlf)).toEqual(box("hello"));
  }
  expect(read("claude-box-paste4")).toEqual(box("[Pasted text #1 +3 lines]"));
  expect(read("codex-box-paste4")).toEqual(
    box("line one\nline two\nline three\nline four"),
  );
  expect(read("codex-box-paste-large")).toEqual(
    box("[Pasted Content 2468 chars]"),
  );
  expect(read("pi-box-paste15")).toEqual(box("[paste #1 +15 lines]"));
  // A line that the box wraps reads as two.
  expect(read("claude-box-wrapped")).toEqual(
    box(
      "This draft is one long line that the box has to wrap, since it is longer than the width of the pane, and it goes on\na bit more here.",
    ),
  );
  expect(read("pi-box-wrapped")).toEqual(
    box(
      "This draft is one long line that the box has to wrap, since it is longer than the width of the pane, and it goes on a\nbit more here.",
    ),
  );
});

test("Claude's box reads under a border with the session's title", () => {
  // Claude 2.1.318 writes the title in the border's gray, such as a fork's.
  const titled = fixture("claude-box-typed").replace(
    `${"─".repeat(40)}\x1b[0m`,
    " Load test setup ⑂ back to load testing ─\x1b[0m",
  );
  expect(titled).not.toEqual(fixture("claude-box-typed"));
  expect(readScreen("claude", titled)).toEqual(box("hello"));
});

test("Codex's box ends above its footer, so a blank line inside a draft stays", () => {
  const paragraphs = fixture("codex-box-paste4").replace(
    "line two",
    "        ",
  );
  expect(readScreen("codex", paragraphs)).toEqual(
    box("line one\n\nline three\nline four"),
  );
});

test("a prompt in Codex's history above another view is no box", () => {
  // codex-stopped-box without its box: the last "›" line is then the
  // history's "› Reply with B", above "■ Conversation interrupted".
  const noBox = fixture("codex-stopped-box")
    .split("\n")
    .map((line) => (line.includes("Ask Codex") ? "" : line))
    .join("\n");
  expect(noBox).not.toContain("Ask Codex");
  expect(readScreen("codex", noBox)).toEqual({ kind: "unknown" });
});

test("Codex's box needs the status line under it", () => {
  // An approval's rows start with "›" too, and it has no status line.
  const lines = fixture("codex-box-typed").split("\n");
  lines[lines.length - 2] = "  Press enter to confirm or esc to cancel";
  expect(readScreen("codex", lines.join("\n"))).toEqual({ kind: "unknown" });
});

test("a stop or a rewind leaves a prompt in the box", () => {
  expect(read("claude-stopped-early")).toEqual(
    box("Write a 1500-word story about a fox. No tools."),
  );
  expect(read("claude-rewound-paste")).toEqual(
    box("[Pasted text #5 +3 lines]"),
  );
  expect(read("codex-rewound")).toEqual(box("Reply with OK 3"));
  expect(read("pi-stopped-box")).toEqual(box("Reply with B"));
  expect(read("pi-rewound")).toEqual(
    box(
      "Reply with OK 8\nThis prompt has a second line.\nAnd a third.\nAnd a fourth.",
    ),
  );
});

test("Claude's menu marks the selected row, and ends a cut row with …", () => {
  expect(read("claude-rewind-open")).toEqual(row("(current)"));
  expect(read("claude-rewind-top")).toEqual(row("Reply with OK 1"));
  expect(read("claude-rewind-paste-up1")).toEqual(
    row(
      "Reply with OK 7. This sentence only makes the prompt longer than one row of the pane, so that we can see how",
      "start",
    ),
  );
  // A prompt of several lines shows its first line.
  expect(read("claude-rewind-paste-up2")).toEqual(
    row("Reply with OK 8", "start"),
  );
});

test("Claude lists a skill command as a row with its text", () => {
  expect(read("claude-rewind-skill-up2")).toEqual(
    row("/say-ok with some arguments"),
  );
});

test("Claude wraps a long quoted line, and cuts the quote without a mark", () => {
  const wide = read("claude-rewind-options-wide");
  expect(wide.kind === "choices" && wide.message).toBe(
    "Reply with OK 1. This first line is longer than the width of the pane, so that we can see whether the\nconfirmation cuts it with an ellipsis or wraps it.\nThis is the second line.",
  );
  // About 500 characters of a first line of 776, cut inside a word.
  const veryWide = read("claude-rewind-options-verywide");
  expect(veryWide.kind === "choices" && veryWide.message).toEndWith(
    "word69 word70 wo",
  );
});

test("Claude quotes the picked message and numbers its options", () => {
  expect(read("claude-rewind-options-edit")).toEqual({
    kind: "choices",
    message:
      'Use the Edit tool to append a line "three" to notes.txt, then reply with OK 11',
    choices: [
      { label: "Restore code and conversation", key: "1", selected: true },
      { label: "Restore conversation", key: "2", selected: false },
      { label: "Restore code", key: "3", selected: false },
      { label: "Summarize from here", key: "4", selected: false },
      { label: "Summarize up to here", key: "5", selected: false },
    ],
  });
  // Without file changes, there are no code options.
  const nocode = read("claude-rewind-options-nocode");
  expect(
    nocode.kind === "choices" && nocode.choices.map((c) => c.label),
  ).toEqual([
    "Restore conversation",
    "Summarize from here",
    "Summarize up to here",
    "Never mind",
  ]);
  // Claude 2.1.327 words its question differently.
  expect(read("claude-rewind-options-327")).toEqual(nocode);
  // Claude quotes at most four lines.
  const long = read("claude-rewind-options-long");
  expect(long.kind === "choices" && long.message).toBe(
    "Reply with OK 9\nfiller line 1\nfiller line 2\nfiller line 3",
  );
});

test("Codex marks the selected prompt in reverse video and shows it whole", () => {
  expect(read("codex-rewind-open")).toEqual(
    row(
      "Reply with OK 7. This sentence only makes the prompt longer than one row of the pane, so that we can see how the\nmenu cuts it off at the edge.",
    ),
  );
  expect(read("codex-rewind-left1")).toEqual(
    row(
      "Reply with OK 8\nThis prompt has a second line.\nAnd a third.\nAnd a fourth.",
    ),
  );
  expect(read("codex-rewind-left2")).toEqual(row("Reply with B"));
  // A prompt taller than the pane shows its end at the top.
  const long = read("codex-browse-long");
  expect(long.kind === "menu" && long.selected?.part).toBe("end");
  expect(long.kind === "menu" && long.selected?.text.split("\n").at(-1)).toBe(
    "filler line 49",
  );
});

test("Codex's newest note tells a refused pick from a rewind", () => {
  expect(codexRefusal(fixture("codex-rewind-steer-refused"))).toBe(
    "Failed to edit the selected prompt: the selected prompt is a steer and cannot be edited independently",
  );
  expect(codexRefusal(fixture("codex-rewound"))).toBeNull();
  expect(codexRefusal(fixture("codex-start-empty"))).toBeNull();
});

test("Pi's /tree marks the selected row, joins its lines, and cuts it at the edge", () => {
  // Before C-u, the selection is the current entry.
  expect(read("pi-tree-open")).toEqual(row("assistant: OK 7"));
  expect(read("pi-tree-users")).toEqual(
    row(
      "Reply with OK 7. This sentence only makes the prompt longer than one row of the pane, so that we can see how",
      "start",
    ),
  );
  expect(read("pi-tree-users-up1")).toEqual(
    row(
      "Reply with OK 8 This prompt has a second line. And a third. And a fourth.",
    ),
  );
  // The active branch comes first, under tree lines.
  expect(read("pi-tree-branches")).toEqual(row("Reply with OK 10"));
  expect(read("pi-tree-summary-ask")).toEqual({
    kind: "choices",
    message: null,
    choices: [
      { label: "No summary", key: null, selected: true },
      { label: "Summarize", key: null, selected: false },
      { label: "Summarize with custom prompt", key: null, selected: false },
    ],
  });
});

test("Pi's /import asks before it replaces the session, and names the file", () => {
  // Pi 1.5.2, in the live test of docs/edit-block.org. The read joins the
  // lines of the wrapped path.
  expect(read("pi-import")).toEqual({
    kind: "choices",
    message:
      "Replace current session with/tmp/hd-editlive-pi/agent/sessions/--tmp-hd-editlive-pi-work--/2026-11-17T10-48-51-158Z_01a1e91f-b2d6-7419-85b3-4249809769d8.jsonl?",
    choices: [
      { label: "Yes", key: null, selected: true },
      { label: "No", key: null, selected: false },
    ],
  });
});

test("a screen without a box or menu reads as unknown", () => {
  expect(readScreen("claude", "")).toEqual({ kind: "unknown" });
  expect(readScreen("codex", "some shell output\n$ ")).toEqual({
    kind: "unknown",
  });
  expect(
    readScreen("pi", "\u001b[0m\u001b[38;2;1;2;3mnothing\u001b[0m"),
  ).toEqual({ kind: "unknown" });
});

function dialog(name: string): Dialog | null {
  return readDialog(name.split("-")[0] as Program, fixture(name));
}

/** The path of the scratch folders in the live tests of the dialogs. */
const RUN =
  "/private/tmp/claude-501/-Users-sample-projects-ai-herdr-dashboard/26d3032a-6bf2-4fce-ac1c-eec5e0277c78/scratchpad";

test("each program's dialogs read as text, rows, and the marked row", () => {
  // Claude's trust check: no numbers. The folder wraps at the pane's edge.
  const trust = `Accessing workspace:

${RUN}/tru
st/work/claude

Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source
project, or work from your team). If not, take a moment to review what's in this folder first.

Claude Code'll be able to read, edit, and execute files here.

Security guide`;
  const trustRows = ["No, exit", "Yes, I trust this folder"];
  expect(dialog("claude-trust")).toEqual({
    text: trust,
    rows: trustRows,
    selected: 0,
  });
  expect(dialog("claude-trust-yes")).toMatchObject({
    rows: trustRows,
    selected: 1,
  });

  // A permission prompt: its question right above the rows, a wrapped row,
  // and the lines of "╌" left out.
  const bash = {
    text: `Bash command
Tip: auto mode handles these prompts for you — choose "switch to auto mode" below
Create empty file made-by-test in working directory
touch made-by-test
Do you want to proceed?`,
    rows: [
      "Yes",
      "Yes, and always allow access to /private/tmp/claude-501/-Users-sample-projects-ai-herdr-dashboard/26d3032a-6bf2-4\nfce-ac1c-eec5e0277c78/scratchpad/trust/run3/work/perm from this project",
      "Yes, and switch to auto mode · auto mode handles these prompts for you",
      "No",
    ],
  };
  expect(dialog("claude-permission-bash")).toEqual({ ...bash, selected: 0 });
  expect(dialog("claude-permission-bash-3")).toEqual({ ...bash, selected: 2 });
  // A file's lines keep their indent past the dialog's own.
  expect(dialog("claude-permission-write")).toMatchObject({
    text: "Create file\nhello.txt\n 1 hi\nDo you want to create hello.txt?",
    selected: 0,
  });

  // The question of /model in a conversation with turns, one column further
  // right.
  expect(dialog("claude-switch-model")).toEqual({
    text: `Switch model?
Your next response will be slower and use more tokens

This conversation is cached for the current model. Switching to Sonnet 5.5 means the full history gets re-read.`,
    rows: ["Yes, switch to Sonnet 5.5", "No, go back"],
    selected: 0,
  });

  // Codex's approval below its history, and its folder access screen.
  const approval = {
    text: `Would you like to run the following command?

Environment: local

Reason: Allow creating made-by-test in the current directory? The filesystem sandbox is read-only.

$ touch made-by-test`,
    rows: [
      "Yes, proceed (y)",
      "Yes, and don't ask again for commands that start with `touch made-by-test` (p)",
      "No, and tell Codex what to do differently (esc)",
    ],
  };
  expect(dialog("codex-approval")).toEqual({ ...approval, selected: 0 });
  expect(dialog("codex-approval-2")).toEqual({ ...approval, selected: 1 });
  expect(dialog("codex-trust")).toMatchObject({
    rows: ["Trust and continue", "Back to Agent Command Center"],
    selected: 0,
  });
  expect(dialog("codex-trust")?.text).toStartWith("Folder access\n");

  // Pi's trust prompt: the parent folder's lines belong to its row.
  const piRows = (run: string) => [
    "Trust",
    `Trust parent folder\n(${RUN}/tr\nust/${run}work)`,
    "Trust (this session only)",
    "Do not trust",
    "Do not trust (this session only)",
  ];
  expect(dialog("pi-trust")).toMatchObject({ rows: piRows(""), selected: 0 });
  expect(dialog("pi-trust-3")).toMatchObject({
    rows: piRows("run2/"),
    selected: 2,
  });
  expect(dialog("pi-trust")?.text).toStartWith("Trust project folder?\n");
});

test("prompt boxes, rewind menus, and Claude's rewind options read as no dialog", () => {
  const dialogs = /trust|permission|approval|switch-model/;
  const others = readdirSync(join(import.meta.dir, "fixtures/screens"))
    .map((file) => file.replace(/\.ansi$/, ""))
    .filter((name) => !dialogs.test(name));
  expect(others.length).toBeGreaterThan(50);
  for (const name of others) expect([name, dialog(name)]).toEqual([name, null]);
});
