import { describe, expect, test } from "bun:test";
import {
  CLOSED,
  CONVERSATION,
  type Context,
  chordCommand,
  EMPTY_KEY_STATE,
  filterHelp,
  isKeySequence,
  type KeyPress,
  type KeyState,
  keepSelection,
  keyName,
  keyProblems,
  lookup,
  matchesWords,
  matchRuns,
  move,
  OVERVIEW,
  prefixNumericValue,
  ROUTINE_EDITOR,
  type ShownRow,
  STATUS,
  STATUS_LOG,
  TABLES,
  type Table,
  typedChar,
  windowLineTarget,
  withKeys,
} from "./keys.ts";

/** Feeds a sequence of keys through lookup(), returning the last result. */
function feed<T extends Table>(
  table: T,
  keys: readonly string[],
  contexts: readonly Context[],
) {
  let state: KeyState = EMPTY_KEY_STATE;
  let last: ReturnType<typeof lookup<T>> | undefined;
  for (const key of keys) {
    last = lookup(table, state, key, contexts);
    state = last.type === "prefix" ? last.state : EMPTY_KEY_STATE;
  }
  return last;
}

const press = (key: string, mods: Partial<KeyPress> = {}): KeyPress => ({
  key,
  code: "",
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  isComposing: false,
  ...mods,
});

/** The key name of a keydown. */
const name = (key: string, mods: Partial<KeyPress> = {}) =>
  keyName(press(key, mods));

test("typedChar gives the character that a key types, and none for an arrow", () => {
  expect(typedChar("a")).toBe("a");
  expect(typedChar("SPC")).toBe(" ");
  for (const name of ["←", "→", "↑", "↓", "RET", "C-a"])
    expect(typedChar(name)).toBeUndefined();
});

describe("keyName", () => {
  test("a printable key is its character, with Shift in it", () => {
    expect(name("n")).toBe("n");
    expect(name("N", { shiftKey: true })).toBe("N");
    expect(name("?", { shiftKey: true })).toBe("?");
    expect(name("<", { shiftKey: true, altKey: true })).toBe("M-<");
  });

  test("Option with a digit is M- and the digit, as macOS types a character", () => {
    expect(name("¡", { altKey: true, code: "Digit1" })).toBe("M-1");
    expect(name("ª", { altKey: true, code: "Digit9" })).toBe("M-9");
  });

  test("a letter with Shift and Cmd or Ctrl is upper case, as macOS gives it lower case", () => {
    expect(name("t", { shiftKey: true, metaKey: true })).toBe("s-T");
    expect(name("T", { shiftKey: true, metaKey: true })).toBe("s-T");
    expect(name("t", { shiftKey: true, ctrlKey: true })).toBe("C-T");
    expect(name("t", { metaKey: true })).toBe("s-t");
    // Caps Lock with Shift types a lower case letter, and stays so.
    expect(name("t", { shiftKey: true })).toBe("t");
  });

  test("Ctrl and Alt come first, in Emacs order", () => {
    expect(name("n", { ctrlKey: true })).toBe("C-n");
    expect(name("x", { altKey: true })).toBe("M-x");
    expect(name("x", { ctrlKey: true, altKey: true })).toBe("C-M-x");
    expect(name("v", { ctrlKey: true, altKey: true })).toBe("C-M-v");
    expect(name("V", { ctrlKey: true, altKey: true, shiftKey: true })).toBe(
      "C-M-V",
    );
    expect(name("v", { ctrlKey: true, altKey: true, shiftKey: true })).toBe(
      "C-M-V",
    );
    expect(
      name("◊", { ctrlKey: true, altKey: true, shiftKey: true, code: "KeyV" }),
    ).toBe("C-M-V");
  });

  test("named keys, with Shift spelled out", () => {
    expect(name("Enter")).toBe("RET");
    expect(name("Enter", { ctrlKey: true })).toBe("C-RET");
    expect(name("Tab")).toBe("TAB");
    expect(name("Tab", { shiftKey: true })).toBe("S-TAB");
    expect(name(" ")).toBe("SPC");
    expect(name("Unidentified", { ctrlKey: true, code: "Space" })).toBe(
      "C-SPC",
    );
    expect(name("Escape")).toBe("ESC");
    expect(name("ArrowDown")).toBe("↓");
    expect(name("ArrowDown", { ctrlKey: true })).toBe("C-↓");
    expect(name("PageUp")).toBe("PgUp");
    expect(name("F5")).toBe("F5");
  });

  test("Meta (Cmd) is super, s-", () => {
    expect(name("Enter", { metaKey: true })).toBe("s-RET");
    expect(name("c", { metaKey: true })).toBe("s-c");
    expect(name("Enter", { ctrlKey: true, metaKey: true })).toBe("C-s-RET");
  });

  test("Option on macOS composes, so its letters come from the key's place", () => {
    const option = { altKey: true, code: "KeyX" };
    expect(name("≈", option)).toBe("M-x");
    expect(name("˛", { ...option, shiftKey: true })).toBe("M-X");
    expect(name("Dead", { altKey: true, code: "KeyN" })).toBe("M-n");
  });

  test("Option-Shift-comma and period reach the first and last commands on every page", () => {
    for (const [key, code, symbol, plain, position] of [
      ["¯", "Comma", "<", ",", "first"],
      ["˘", "Period", ">", ".", "last"],
    ] as const) {
      const event = press(key, { code, altKey: true, shiftKey: true });
      const sequence = keyName(event) ?? "";
      expect(sequence).toBe(`M-${symbol}`);
      for (const page of ["overview", "conversation", "closed"] as const) {
        expect(
          lookup(TABLES[page], EMPTY_KEY_STATE, sequence, ["list"]),
        ).toMatchObject({
          type: "run",
          command: `${position}-${page === "conversation" ? "block" : "row"}`,
        });
      }
      // Without Shift, the key's own character.
      expect(name(key, { code, altKey: true })).toBe(`M-${plain}`);
    }
  });

  test("Option names its punctuation by its place on the U.S. layout, also with Shift", () => {
    expect(name("÷", { altKey: true, code: "Slash" })).toBe("M-/");
    expect(name("≥", { altKey: true, code: "Period" })).toBe("M-.");
    expect(name("€", { altKey: true, shiftKey: true, code: "Digit2" })).toBe(
      "M-@",
    );
    expect(name("ﬂ", { altKey: true, shiftKey: true, code: "Digit6" })).toBe(
      "M-^",
    );
    // Alt on Linux already gives the key's own character.
    expect(name("/", { altKey: true, code: "Slash" })).toBe("M-/");
  });

  test("Alt on Linux keeps the typed character", () => {
    expect(name("x", { altKey: true, code: "KeyX" })).toBe("M-x");
    const shifted = { altKey: true, shiftKey: true, code: "Comma" };
    expect(name("<", shifted)).toBe("M-<");
  });

  test("modifiers alone and composing keys have no name", () => {
    expect(name("Control", { ctrlKey: true })).toBeUndefined();
    expect(name("Shift", { shiftKey: true })).toBeUndefined();
    expect(name("Meta", { metaKey: true })).toBeUndefined();
    expect(name("a", { isComposing: true })).toBeUndefined();
  });
});

/** The sections of the branch, merge, and side chat menus, which are no pages. */
const MENU_SECTIONS = ["branch-menu", "merge-menu", "side-menu"];

describe("the binding tables", () => {
  for (const [section, table] of Object.entries(TABLES)) {
    test(`${section}: every key can reach its command, and takes no key from a text field`, () => {
      expect(keyProblems(table)).toEqual([]);
    });

    test(`${section}: every key is a name that keyName gives`, () => {
      const sequences = table.flatMap((s) => s.commands.flatMap((c) => c.keys));
      expect(sequences.filter((k) => !isKeySequence(k))).toEqual([]);
    });

    test(`${section}: every name names one command, and a page has the shared ones`, () => {
      const commands = (table as Table).flatMap((s) => s.commands);
      const names = commands.map((c) => c.name);
      // A command in two sections, such as stop in the list and the panel,
      // is the same command.
      const byName = new Map(commands.map((c) => [c.name, c]));
      expect(commands.filter((c) => byName.get(c.name) !== c)).toEqual([]);
      // The palette's and the menus' keys apply only there, so they share none.
      if (!["palette", ...MENU_SECTIONS].includes(section))
        expect(names).toEqual(
          expect.arrayContaining(["help", "palette", "cancel"]),
        );
    });
  }
});

test("the routine editor starts, discards, and shows YAML from its fields too, and q types there", () => {
  const list: Context[] = ["list", "everywhere"];
  const field: Context[] = ["text", "everywhere"];
  const task: Context[] = ["editor", "writing", "text", "everywhere"];
  for (const where of [list, field, task]) {
    expect(feed(ROUTINE_EDITOR, ["C-c", "C-c"], where)).toMatchObject({
      command: "commit-routine",
    });
    expect(feed(ROUTINE_EDITOR, ["C-c", "C-k"], where)).toMatchObject({
      command: "drop-routine",
    });
    expect(feed(ROUTINE_EDITOR, ["C-c", "v"], where)).toMatchObject({
      command: "toggle-yaml",
    });
    expect(feed(ROUTINE_EDITOR, ["C-x", "C-j"], where)).toMatchObject({
      command: "quit",
    });
  }
  expect(feed(ROUTINE_EDITOR, ["q"], list)).toMatchObject({ command: "quit" });
  expect(feed(ROUTINE_EDITOR, ["q"], field)?.type).toBe("unbound");
  expect(feed(ROUTINE_EDITOR, ["S-RET"], task)).toMatchObject({
    command: "newline",
  });
});

describe("configured keys", () => {
  test("a configured key is a name that keyName gives", () => {
    for (const ok of ["n", "N", "?", "C-x n s", "M-<", "C-M-x", "S-TAB"])
      expect(isKeySequence(ok)).toBe(true);
    for (const ok of ["s-RET", "C-↓", "PgDn", "F5", "C-Backspace"])
      expect(isKeySequence(ok)).toBe(true);
    // S- with a character, modifiers out of order, unknown names, gaps.
    for (const bad of ["S-a", "M-C-x", "Enter", "Ctrl-x", "C-", "n  p", ""])
      expect(isKeySequence(bad)).toBe(false);
  });

  test("withKeys rebinds the named commands, and keyProblems names each clash", () => {
    const keys = (table: Table, name: string) =>
      table.flatMap((s) => s.commands).find((c) => c.name === name)?.keys;
    const table = withKeys(OVERVIEW, { "next-row": ["j"], refresh: [] });
    expect(keys(table, "next-row")).toEqual(["j"]);
    expect(keys(table, "refresh")).toEqual([]);
    expect(keys(table, "previous-row")).toEqual(["p", "C-p", "↑"]);
    expect(lookup(table, EMPTY_KEY_STATE, "j", ["list"])).toMatchObject({
      command: "next-row",
    });
    expect(keyProblems(withKeys(OVERVIEW, { refresh: ["n", "C-x"] }))).toEqual([
      '"n" is bound twice, to next-row and refresh',
      '"C-x" (refresh) starts "C-x g" (branch-log)',
      '"C-x" (refresh) starts "C-x n s" (narrow)',
      '"C-x" (refresh) starts "C-x n w" (widen)',
      '"C-x" (refresh) starts "C-x r l" (pins)',
      '"C-x" (refresh) starts "C-x t 2" (new-tab)',
      '"C-x" (refresh) starts "C-x t 0" (close-tab)',
      '"C-x" (refresh) starts "C-x t r" (rename-tab)',
      '"C-x" (refresh) starts "C-x t o" (next-tab)',
      '"C-x" (refresh) starts "C-x t O" (previous-tab)',
      '"C-x" (refresh) starts "C-x t m" (move-tab-right)',
      '"C-x" (refresh) starts "C-x t u" (reopen-tab)',
      '"C-x" (refresh) starts "C-x t RET" (switch-to-tab)',
      '"C-x" (refresh) starts "C-x t 1" (close-other-tabs)',
      '"C-x" (refresh) starts "C-x 3" (split-window-right)',
      '"C-x" (refresh) starts "C-x 2" (split-window-below)',
      '"C-x" (refresh) starts "C-x 0" (delete-window)',
      '"C-x" (refresh) starts "C-x 1" (delete-other-windows)',
      '"C-x" (refresh) starts "C-x +" (balance-windows)',
      '"C-x" (refresh) starts "C-x o" (other-window)',
      '"C-x" (refresh) starts "C-x b" (switch-to-buffer)',
      '"C-x" (refresh) starts "C-x 4 b" (switch-to-buffer-other-window)',
      '"C-x" (refresh) starts "C-x r L" (all-pins)',
      '"C-x" (refresh) starts "C-x ←" (previous-buffer)',
      '"C-x" (refresh) starts "C-x →" (next-buffer)',
      '"C-x" (refresh) starts "C-x k" (kill-buffer)',
      '"C-x" (refresh) starts "C-x i" (insert-conversation)',
      '"C-x" (refresh) starts "C-x C-f" (complete-file)',
      '"C-x" (refresh) starts "C-x R" (mc/edit-lines)',
      '"C-x" (refresh) starts "C-x h" (select-all)',
      '"C-x" (refresh) starts "C-x C-x" (exchange-point-and-mark)',
      '"C-x" (refresh) starts "C-x C-u" (upcase-region)',
      '"C-x" (refresh) starts "C-x C-l" (downcase-region)',
    ]);
  });

  test("keyProblems refuses keys that lookup reads otherwise, or that a text field needs", () => {
    const problems = keyProblems(
      withKeys(OVERVIEW, {
        // The lookup and the help read these as one key.
        "prefix-argument": ["C-c u"],
        "digit-argument": ["C-x"],
        "negative-argument": ["C-c -"],
        help: ["C-h ?"],
        // C-g cancels the sequence after C-x.
        narrow: ["C-x C-g"],
        // The panel and "everywhere" apply in text fields.
        send: ["SPC"],
        palette: ["x", "M-x"],
      }),
    );
    expect(problems).toEqual(
      expect.arrayContaining([
        '"C-x C-g" (narrow) holds C-g, which cancels a sequence',
        'help takes one key, not "C-h ?"',
        'prefix-argument takes one key, not "C-c u"',
        'digit-argument key "C-x" must end in a digit 0-9',
        'negative-argument takes one key, not "C-c -"',
        '"x" (palette) applies in text fields, so it must not start with a key that types a character',
        '"SPC" (send) applies in text fields, so it must not start with a key that types a character',
      ]),
    );
    // Legacy literal C-u sequences are refused with a clear migration error.
    expect(
      keyProblems(
        withKeys(CONVERSATION, {
          "join-next-line": ["C-u M-^"],
          "pop-to-mark-command": ["C-u C-SPC"],
          "mark-unread-stay": ["C-u C-M-u"],
        }),
      ),
    ).toEqual([
      '"C-u C-M-u" (mark-unread-stay) starts with "C-u" (prefix-argument); prefix-argument applies everywhere, so use C-u before the base command instead',
      '"C-u M-^" (join-next-line) starts with "C-u" (prefix-argument); prefix-argument applies everywhere, so use C-u before the base command instead',
      '"C-u C-SPC" (pop-to-mark-command) starts with "C-u" (prefix-argument); prefix-argument applies everywhere, so use C-u before the base command instead',
    ]);
    // Disabling prefix-argument allows C-u sequences again, and direct custom bindings on alias commands stay valid.
    expect(
      keyProblems(
        withKeys(CONVERSATION, {
          "prefix-argument": [],
          "pop-to-mark-command": ["C-u C-SPC"],
        }),
      ),
    ).toEqual([]);
    expect(
      keyProblems(
        withKeys(CONVERSATION, {
          "pop-to-mark-command": ["C-M-SPC"],
        }),
      ),
    ).toEqual([]);
    // A named key types no character.
    expect(
      keyProblems(withKeys(OVERVIEW, { cancel: ["ESC"], send: ["RET"] })),
    ).toEqual([]);
  });

  test("a chord is two keys that type characters, works in either order, and only where text fields are", () => {
    for (const ok of ["<key-chord> h ,", "<key-chord> SPC j"])
      expect(isKeySequence(ok)).toBe(true);
    for (const bad of [
      "<key-chord> h",
      "<key-chord> C-h ,",
      "<key-chord> h RET",
    ])
      expect(isKeySequence(bad)).toBe(false);
    const PANEL: Context[] = ["panel", "writing", "text", "everywhere"];
    const table = TABLES.overview;
    expect(chordCommand(table, "h", ",", PANEL)).toBe("iy-go-to-char");
    expect(chordCommand(table, ",", "h", PANEL)).toBe("iy-go-to-char");
    expect(chordCommand(table, "h", "m", PANEL)).toBe(
      "iy-go-up-to-char-backward",
    );
    expect(chordCommand(table, "h", ",", ["everywhere"])).toBeUndefined();
    expect(chordCommand(table, "h", "j", PANEL)).toBeUndefined();
    expect(
      keyProblems(withKeys(OVERVIEW, { "next-row": ["n", "<key-chord> j k"] })),
    ).toEqual([
      `"<key-chord> j k" (next-row) is a chord, which works only in text fields and for the cursor in a block's text`,
    ]);
  });

  test("a list binding may take the keys of an everywhere one, but not start its sequence", () => {
    const conversation = TABLES.conversation;
    expect(keyProblems(withKeys(conversation, { back: ["q", "ESC"] }))).toEqual(
      [],
    );
    expect(keyProblems(withKeys(conversation, { back: ["M-x z"] }))).toEqual([
      '"M-x" (palette) starts "M-x z" (back)',
    ]);
  });

  test("app-only commands keep their keys in the app and drop them in a browser", () => {
    const LIST: Context[] = ["list", "everywhere"];
    const TEXT: Context[] = ["text", "everywhere"];
    const inApp = withKeys(OVERVIEW, {}, true);
    const inBrowser = withKeys(OVERVIEW, { "next-tab": ["C-x t n"] }, false);
    const cases: [string[], string, string][] = [
      [[], "C-TAB", "next-tab"],
      [[], "C-PgDn", "next-tab"],
      [["C-x", "t"], "o", "next-tab"],
      [[], "C-S-TAB", "previous-tab"],
      [[], "C-PgUp", "previous-tab"],
      [["C-x", "t"], "O", "previous-tab"],
      [[], "C-S-PgDn", "move-tab-right"],
      [["C-x", "t"], "m", "move-tab-right"],
      [[], "C-S-PgUp", "move-tab-left"],
      [["C-x", "t"], "u", "reopen-tab"],
      [["C-x", "t"], "RET", "switch-to-tab"],
      [["C-x", "t"], "1", "close-other-tabs"],
      [[], "M-←", "history-back"],
      [[], "M-→", "history-forward"],
    ];
    for (const [pending, key, command] of cases) {
      const state: KeyState = { ...EMPTY_KEY_STATE, pending };
      expect(lookup(inApp, state, key, LIST)).toMatchObject({
        type: "run",
        command,
      });
      expect(lookup(inApp, state, key, TEXT)).toMatchObject({
        type: "run",
        command,
      });
      expect(lookup(inBrowser, state, key, LIST)).toMatchObject({
        type: pending.length ? "undefined" : "unbound",
      });
    }
    // Even reconfigured keys on an app-only command stay unbound in a browser.
    expect(
      lookup(
        inBrowser,
        { ...EMPTY_KEY_STATE, pending: ["C-x", "t"] },
        "n",
        LIST,
      ),
    ).toEqual({
      type: "undefined",
      keys: ["C-x", "t", "n"],
    });
    // Non-app-only tab commands stay bound in both, and C-x t lists only them in a browser.
    expect(
      lookup(inBrowser, { ...EMPTY_KEY_STATE, pending: ["C-x"] }, "t", LIST),
    ).toMatchObject({
      type: "prefix",
      next: [
        { key: "2", label: "Open new tab on overview" },
        { key: "0", label: "Close current tab" },
        {
          key: "r",
          label: "Rename tab (empty resets to page title)",
        },
      ],
    });
    // The app-only commands remain in the table for the palette, without keys.
    const nextTab = inBrowser
      .flatMap((s) => s.commands)
      .find((c) => c.name === "next-tab");
    expect(nextTab?.keys).toEqual([]);
  });
});

describe("lookup", () => {
  const LIST: Context[] = ["list", "everywhere"];
  const PANEL: Context[] = ["panel", "writing", "text", "everywhere"];
  const TEXT: Context[] = ["text", "everywhere"];
  const pending = (...keys: string[]): KeyState => ({
    ...EMPTY_KEY_STATE,
    pending: keys,
  });

  test("a bound key runs its command", () => {
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "n", LIST)).toEqual({
      type: "run",
      command: "next-row",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "M-x", TEXT)).toEqual({
      type: "run",
      command: "palette",
    });
  });

  test("a C-x sequence applies in every context, as Emacs's C-x map is global", () => {
    const own = withKeys(CONVERSATION, { back: ["q", "C-x d"] });
    expect(keyProblems(own)).toEqual([]);
    expect(lookup(own, pending("C-x"), "d", PANEL)).toMatchObject({
      command: "back",
    });
    expect(lookup(own, EMPTY_KEY_STATE, "q", PANEL)).toEqual({
      type: "unbound",
      argKeys: [],
    });
    // The field's own C-x keys stay its own, so a list command cannot take one.
    expect(lookup(own, pending("C-x"), "h", TEXT)).toMatchObject({
      command: "select-all",
    });
    expect(lookup(own, pending("C-x"), "C-u", TEXT)).toMatchObject({
      command: "upcase-region",
    });
    expect(lookup(own, pending("C-x"), "C-l", TEXT)).toMatchObject({
      command: "downcase-region",
    });
    expect(keyProblems(withKeys(CONVERSATION, { back: ["C-x h"] }))).toEqual([
      '"C-x h" is bound twice, to back and select-all',
    ]);
  });

  test("a key means what its context says", () => {
    // The Emacs keys edit every text field, the writing aids only the
    // panel's and the block editor's.
    expect(lookup(CLOSED, EMPTY_KEY_STATE, "C-a", TEXT)).toMatchObject({
      command: "beginning-of-line",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-j", TEXT)).toEqual({
      type: "unbound",
      argKeys: [],
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-j", PANEL)).toMatchObject({
      command: "newline",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "M-n", LIST)).toMatchObject({
      command: "next-group",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "M-n", PANEL)).toMatchObject({
      command: "next-agent",
    });
    // RET answers in the question form and sends elsewhere in the panel,
    // also where config.yaml takes it off send for a new line.
    const question: Context[] = ["question", ...PANEL];
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "RET", question)).toMatchObject({
      command: "answer-question",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "RET", PANEL)).toMatchObject({
      command: "send",
    });
    const own = withKeys(OVERVIEW, {
      send: ["C-RET"],
      newline: ["RET", "C-j"],
    });
    expect(keyProblems(own)).toEqual([]);
    expect(lookup(own, EMPTY_KEY_STATE, "RET", question)).toMatchObject({
      command: "answer-question",
    });
    expect(lookup(own, EMPTY_KEY_STATE, "RET", PANEL)).toMatchObject({
      command: "newline",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-↓", LIST)).toMatchObject({
      command: "next-group",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-↑", LIST)).toMatchObject({
      command: "previous-group",
    });
    // In every text field, they move by paragraphs.
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-↓", TEXT)).toMatchObject({
      command: "forward-paragraph",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-↑", PANEL)).toMatchObject({
      command: "backward-paragraph",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "n", TEXT)).toEqual({
      type: "unbound",
      argKeys: [],
    });
    // In the panel, → puts in Copilot's suggestion. Without one, the command
    // leaves → to the box, which moves the cursor (keyboard.ts).
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "→", PANEL)).toMatchObject({
      command: "copilot-accept-completion",
    });
    expect(lookup(OVERVIEW, pending("C-c", "q"), "l", PANEL)).toMatchObject({
      command: "copilot-accept-completion-by-line",
    });
  });

  test("a key that starts no binding stays with the browser", () => {
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-f", LIST)).toEqual({
      type: "unbound",
      argKeys: [],
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "s-c", PANEL)).toEqual({
      type: "unbound",
      argKeys: [],
    });
    // S starts setting a status by hand. Plain s stays free.
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "s", LIST)).toEqual({
      type: "unbound",
      argKeys: [],
    });
  });

  test("a prefix waits, and lists the key sequences that can follow, to their ends", () => {
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-x", LIST)).toMatchObject({
      type: "prefix",
      state: { pending: ["C-x"], reading: false, argKeys: [] },
      next: [
        { key: "g", label: "Open conversation with branch graph log" },
        { key: "n s", label: "Narrow overview to selected workspace" },
        {
          key: "n w",
          label: "Widen overview (clear machine, workspace, and search)",
        },
        { key: "i", label: "Insert agent links at cursor" },
        // The text fields' C-x keys are global too, and do nothing here.
        {
          key: "C-f",
          label: "Complete file path from working directory",
        },
        { key: "R", label: "Add cursor to each selected line" },
        { key: "h", label: "Select all text" },
        {
          key: "C-x",
          label: "Swap cursor and mark",
        },
        { key: "C-u", label: "Upcase selection" },
        { key: "C-l", label: "Downcase selection" },
        {
          key: "r l",
          label: "List all pinned blocks",
        },
        { key: "t 2", label: "Open new tab on overview" },
        { key: "t 0", label: "Close current tab" },
        {
          key: "t r",
          label: "Rename tab (empty resets to page title)",
        },
        { key: "t o", label: "Go to next tab" },
        { key: "t O", label: "Go to previous tab" },
        { key: "t m", label: "Move tab right" },
        { key: "t u", label: "Reopen last closed tab" },
        { key: "t RET", label: "Switch to tab by name" },
        { key: "t 1", label: "Close other tabs" },
        { key: "3", label: "Split window right" },
        { key: "2", label: "Split window below" },
        { key: "0", label: "Close current window" },
        { key: "1", label: "Close other windows" },
        { key: "+", label: "Balance window sizes" },
        { key: "o", label: "Focus next window" },
        {
          key: "b",
          label: "Switch buffer in current window",
        },
        {
          key: "4 b",
          label: "Switch buffer in other window",
        },
        {
          key: "r L",
          label: "List all pinned blocks",
        },
        { key: "←", label: "Switch to previous buffer" },
        { key: "→", label: "Switch to next buffer" },
        {
          key: "k",
          label: "Close current buffer, or Clippy in its box",
        },
      ],
    });
    expect(lookup(OVERVIEW, pending("C-x"), "n", LIST)).toMatchObject({
      type: "prefix",
      next: [
        { key: "s", label: "Narrow overview to selected workspace" },
        {
          key: "w",
          label: "Widen overview (clear machine, workspace, and search)",
        },
      ],
    });
    expect(lookup(OVERVIEW, pending("C-x", "n"), "s", LIST)).toMatchObject({
      command: "narrow",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-c", PANEL)).toMatchObject({
      type: "prefix",
    });
    expect(lookup(OVERVIEW, pending("C-c"), "C-c", PANEL)).toMatchObject({
      command: "send",
    });
    // C-c in the list starts C-c C-k, C-c s, which apply in the panel too,
    // C-c f, the global note commands C-c n l/L/a/s, and the window commands
    // C-c ←, C-c →, and C-c c, which opens Clippy everywhere.
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "C-c", LIST)).toMatchObject({
      type: "prefix",
      next: [
        { key: "C-k", label: "Stop current agent turn" },
        {
          key: "s",
          label: "Steer all queued prompts into running turn",
        },
        {
          key: "f",
          label: "Create branch from agent",
        },
        {
          key: "W",
          label: "Keep prompt cache warm",
        },
        {
          key: "n l",
          label: "List all notes",
        },
        {
          key: "n L",
          label: "List all notes",
        },
        { key: "n a", label: "Open notes page" },
        {
          key: "n s",
          label: "Capture a new note at the end of a file that you pick",
        },
        { key: "←" },
        { key: "→" },
        {
          key: "c",
          label: "Toggle Clippy (starts if stopped)",
        },
      ],
    });
    expect(lookup(OVERVIEW, pending("C-c"), "C-k", PANEL)).toMatchObject({
      command: "stop",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "s-RET", PANEL)).toMatchObject({
      command: "send",
    });
  });

  test("global pin, note, and search shortcuts work on every page in list, text, panel, and editor contexts", () => {
    const pages = Object.entries(TABLES).filter(
      ([name]) => !["palette", ...MENU_SECTIONS].includes(name),
    );
    const contextSets: Context[][] = [
      ["list", "everywhere"],
      ["text", "everywhere"],
      ["panel", "writing", "text", "everywhere"],
      ["editor", "writing", "text", "everywhere"],
      ["note-editor", "writing", "text", "everywhere"],
    ];
    const globals: [string[], string][] = [
      [["C-x", "r", "L"], "all-pins"],
      [["C-x", "r", "l"], "pins"],
      [["C-c", "n", "a"], "notes"],
      [["C-c", "n", "s"], "new-note"],
      [["C-c", "n", "l"], "list-notes"],
      [["C-c", "n", "L"], "all-notes"],
      [["M-s", "r"], "search-sessions"],
      [["C-c", "c"], "clippy"],
    ];
    for (const [name, table] of pages) {
      for (const ctxs of contextSets) {
        for (const [seq, cmd] of globals) {
          expect(
            feed(table, seq, ctxs),
            `${name} (${ctxs[0]}) ${seq.join(" ")}`,
          ).toMatchObject({ type: "run", command: cmd });
        }
      }
    }
    // Overview panel also runs new-branch via C-c f, while F types in the panel.
    expect(feed(OVERVIEW, ["C-c", "f"], PANEL)).toEqual({
      type: "run",
      command: "new-branch",
    });
    // Conversation's C-c n b works in block editor and note editor too.
    for (const ctxs of [
      ["editor", "writing", "text", "everywhere"] as Context[],
      ["note-editor", "writing", "text", "everywhere"] as Context[],
    ]) {
      expect(feed(CONVERSATION, ["C-c", "n", "b"], ctxs)).toEqual({
        type: "run",
        command: "toggle-margin",
      });
    }
  });

  test("in a text field, a key that types its character runs no command, also of a section that applies there", () => {
    // new-branch sits in the conversation page's list and panel sections.
    expect(lookup(CONVERSATION, EMPTY_KEY_STATE, "F", LIST)).toMatchObject({
      command: "new-branch",
    });
    expect(lookup(CONVERSATION, EMPTY_KEY_STATE, "F", PANEL)).toEqual({
      type: "unbound",
      argKeys: [],
    });
    expect(lookup(CONVERSATION, pending("C-c"), "f", PANEL)).toMatchObject({
      command: "new-branch",
    });
  });

  test("a pending prefix and a key that binds nothing are undefined", () => {
    expect(lookup(OVERVIEW, pending("C-x"), "z", LIST)).toEqual({
      type: "undefined",
      keys: ["C-x", "z"],
    });
    expect(lookup(OVERVIEW, pending("t"), "q", LIST)).toEqual({
      type: "undefined",
      keys: ["t", "q"],
    });
  });

  test("C-g and ESC quit a pending sequence or prefix argument", () => {
    expect(lookup(OVERVIEW, pending("C-x", "n"), "C-g", LIST)).toEqual({
      type: "quit",
    });
    expect(feed(OVERVIEW, ["C-u", "ESC"], LIST)).toEqual({ type: "quit" });
    expect(feed(OVERVIEW, ["C-3", "C-g"], PANEL)).toEqual({ type: "quit" });
    expect(feed(OVERVIEW, ["M--", "M--", "C-g"], PANEL)).toEqual({
      type: "quit",
    });
    expect(lookup(OVERVIEW, EMPTY_KEY_STATE, "ESC", LIST)).toMatchObject({
      command: "cancel",
    });
  });

  test("the list's or the panel's binding wins over the same keys everywhere", () => {
    const table = withKeys(TABLES.conversation, { back: ["q", "ESC"] });
    expect(lookup(table, EMPTY_KEY_STATE, "ESC", LIST)).toMatchObject({
      command: "back",
    });
    expect(lookup(table, EMPTY_KEY_STATE, "ESC", PANEL)).toMatchObject({
      command: "cancel",
    });
    // A cancel key still ends a pending sequence.
    expect(lookup(table, pending("t"), "ESC", LIST)).toEqual({ type: "quit" });
  });

  test("Emacs-style prefix arguments work everywhere: universal, digits, minus, and termination", () => {
    // Raw C-u, repeated C-u, and signed C-u - C-u.
    expect(feed(OVERVIEW, ["C-u"], LIST)).toEqual({
      type: "prefix",
      state: {
        arg: { kind: "universal", value: 4 },
        reading: true,
        argKeys: ["C-u"],
        pending: [],
      },
      next: [],
    });
    expect(feed(OVERVIEW, ["C-u", "C-u"], LIST)).toMatchObject({
      type: "prefix",
      state: { arg: { kind: "universal", value: 16 }, reading: true },
    });
    expect(feed(OVERVIEW, ["C-u", "-", "C-u"], LIST)).toMatchObject({
      type: "prefix",
      state: { arg: { kind: "universal", value: -4 }, reading: true },
    });

    // Existing C-u flag commands work uniformly in list and panel/text.
    expect(feed(OVERVIEW, ["C-u", "g"], LIST)).toEqual({
      type: "run",
      command: "refresh-all",
      arg: { kind: "universal", value: 4 },
    });
    expect(feed(OVERVIEW, ["C-u", "t", "b"], LIST)).toEqual({
      type: "run",
      command: "chip-blocked",
      arg: { kind: "universal", value: 4 },
    });
    expect(feed(CONVERSATION, ["C-u", "C-M-u"], LIST)).toEqual({
      type: "run",
      command: "mark-unread",
      arg: { kind: "universal", value: 4 },
    });
    expect(feed(CONVERSATION, ["C-u", "C-M-u"], PANEL)).toEqual({
      type: "run",
      command: "mark-unread",
      arg: { kind: "universal", value: 4 },
    });
    expect(feed(CONVERSATION, ["C-u", "M-^"], PANEL)).toEqual({
      type: "run",
      command: "join-line",
      arg: { kind: "universal", value: 4 },
    });
    expect(feed(CONVERSATION, ["C-u", "C-c", "j", "j"], PANEL)).toEqual({
      type: "run",
      command: "join-line",
      arg: { kind: "universal", value: 4 },
    });
    expect(feed(CONVERSATION, ["C-u", "C-SPC"], TEXT)).toEqual({
      type: "run",
      command: "set-mark-command",
      arg: { kind: "universal", value: 4 },
    });

    // Digit arguments, multi-digit numbers, and plain digits overriding list presets while reading.
    expect(feed(OVERVIEW, ["C-3", "x"], TEXT)).toEqual({
      type: "unbound",
      arg: { kind: "number", value: 3 },
      argKeys: ["C-3"],
    });
    expect(feed(OVERVIEW, ["C-1", "2", "n"], LIST)).toEqual({
      type: "run",
      command: "next-row",
      arg: { kind: "number", value: 12 },
    });
    expect(feed(OVERVIEW, ["C-u", "3", "n"], LIST)).toEqual({
      type: "run",
      command: "next-row",
      arg: { kind: "number", value: 3 },
    });
    // C-u after digits terminates reading without dropping the count (C-3 C-u 5 inserts "555").
    expect(feed(OVERVIEW, ["C-3", "C-u", "5"], TEXT)).toEqual({
      type: "unbound",
      arg: { kind: "number", value: 3 },
      argKeys: ["C-3", "C-u"],
    });
    // Plain '-' after digits ends reading (C-3 - inserts "---"), whereas '-' after C-u negates.
    expect(feed(OVERVIEW, ["C-3", "-"], TEXT)).toEqual({
      type: "unbound",
      arg: { kind: "number", value: 3 },
      argKeys: ["C-3"],
    });
    expect(feed(OVERVIEW, ["C-u", "-", "3", "C-f"], TEXT)).toEqual({
      type: "run",
      command: "forward-char",
      arg: { kind: "number", value: -3 },
    });
    // -0 stays bare minus so C-u - 0 5 produces -5.
    expect(feed(OVERVIEW, ["C-u", "-", "0", "5", "C-f"], TEXT)).toEqual({
      type: "run",
      command: "forward-char",
      arg: { kind: "number", value: -5 },
    });
    // M-- negates existing numbers; M-- M-- clears arg while staying in reading mode.
    expect(feed(OVERVIEW, ["C-3", "M--", "C-f"], TEXT)).toEqual({
      type: "run",
      command: "forward-char",
      arg: { kind: "number", value: -3 },
    });
    expect(feed(OVERVIEW, ["M--", "M--"], TEXT)).toEqual({
      type: "prefix",
      state: { reading: true, argKeys: ["M--", "M--"], pending: [] },
      next: [],
    });
    expect(feed(OVERVIEW, ["M--", "M--", "n"], LIST)).toEqual({
      type: "run",
      command: "next-row",
    });
    // Once a command sequence starts, digits belong to the sequence (C-3 C-x t 2 -> new-tab).
    expect(feed(OVERVIEW, ["C-3", "C-x", "t", "2"], LIST)).toEqual({
      type: "run",
      command: "new-tab",
      arg: { kind: "number", value: 3 },
    });
    // Unbound key after C-u returns unbound with argKeys so keyboard.ts can self-insert or echo undefined.
    expect(feed(OVERVIEW, ["C-u", "z"], LIST)).toEqual({
      type: "unbound",
      arg: { kind: "universal", value: 4 },
      argKeys: ["C-u"],
    });
    expect(prefixNumericValue(undefined)).toBe(1);
    expect(prefixNumericValue({ kind: "minus" })).toBe(-1);
    expect(prefixNumericValue({ kind: "universal", value: 16 })).toBe(16);
    expect(prefixNumericValue({ kind: "number", value: 0 })).toBe(0);
  });
});

// Two groups, as the table shows them: a header, then its agents.
const ROWS: ShownRow[] = [
  { key: "group a", header: true, waiting: false, prompt: false, group: "a" },
  { key: "agent 1", header: false, waiting: false, prompt: false, group: "a" },
  { key: "agent 2", header: false, waiting: true, prompt: false, group: "a" },
  { key: "group b", header: true, waiting: false, prompt: false, group: "b" },
  { key: "agent 3", header: false, waiting: false, prompt: false, group: "b" },
  { key: "agent 4", header: false, waiting: true, prompt: false, group: "b" },
];

describe("move", () => {
  test("without a selection, every move selects the first row", () => {
    expect(move(ROWS, undefined, "last-row", 3)).toBe("group a");
    expect(move(ROWS, "agent gone", "next-waiting", 3)).toBe("group a");
    expect(move([], undefined, "next-row", 3)).toBeUndefined();
  });

  test("by row, to the ends, and by screen, without wrapping", () => {
    expect(move(ROWS, "agent 1", "next-row", 3)).toBe("agent 2");
    expect(move(ROWS, "agent 1", "previous-row", 3)).toBe("group a");
    expect(move(ROWS, "group a", "previous-row", 3)).toBe("group a");
    expect(move(ROWS, "agent 4", "next-row", 3)).toBe("agent 4");
    expect(move(ROWS, "agent 2", "first-row", 3)).toBe("group a");
    expect(move(ROWS, "agent 2", "last-row", 3)).toBe("agent 4");
    expect(move(ROWS, "agent 1", "page-down", 3)).toBe("agent 3");
    expect(move(ROWS, "agent 3", "page-down", 3)).toBe("agent 4");
    expect(move(ROWS, "agent 1", "page-up", 3)).toBe("group a");
  });

  test("by group header", () => {
    expect(move(ROWS, "agent 1", "next-group", 3)).toBe("group b");
    expect(move(ROWS, "group b", "next-group", 3)).toBe("group b");
    expect(move(ROWS, "agent 3", "previous-group", 3)).toBe("group b");
    expect(move(ROWS, "group b", "previous-group", 3)).toBe("group a");
    expect(move(ROWS, "agent 4", "group-header", 3)).toBe("group b");
    expect(move(ROWS, "group b", "group-header", 3)).toBe("group b");
  });

  test("to agents that wait for Robert, and to agents only", () => {
    expect(move(ROWS, "group a", "next-waiting", 3)).toBe("agent 2");
    expect(move(ROWS, "agent 2", "next-waiting", 3)).toBe("agent 4");
    expect(move(ROWS, "agent 4", "next-waiting", 3)).toBe("agent 4");
    expect(move(ROWS, "agent 3", "previous-waiting", 3)).toBe("agent 2");
    expect(move(ROWS, "agent 2", "next-agent", 3)).toBe("agent 3");
    expect(move(ROWS, "agent 3", "previous-agent", 3)).toBe("agent 2");
    expect(move(ROWS, "agent 1", "previous-agent", 3)).toBe("agent 1");
  });

  test("to prompts", () => {
    const blocks: ShownRow[] = [
      "prompt 1",
      "reply 1",
      "prompt 2",
      "reply 2",
    ].map((key) => ({
      key,
      header: false,
      waiting: false,
      prompt: key.startsWith("prompt"),
      group: "",
    }));
    expect(move(blocks, "reply 2", "previous-prompt", 3)).toBe("prompt 2");
    expect(move(blocks, "prompt 2", "previous-prompt", 3)).toBe("prompt 1");
    expect(move(blocks, "prompt 1", "previous-prompt", 3)).toBe("prompt 1");
    expect(move(blocks, "prompt 1", "next-prompt", 3)).toBe("prompt 2");
    expect(move(blocks, "prompt 2", "next-prompt", 3)).toBe("prompt 2");
  });

  test("a view without groups has no headers", () => {
    const flat = ROWS.filter((r) => !r.header);
    expect(move(flat, "agent 2", "group-header", 3)).toBe("agent 2");
    expect(move(flat, "agent 2", "next-group", 3)).toBe("agent 2");
  });

  test("signed counts step N items, reverse paired directions when negative, and stay on 0", () => {
    expect(move(ROWS, "group a", "next-row", 3, 3)).toBe("group b");
    expect(move(ROWS, "group b", "next-row", 3, -2)).toBe("agent 1");
    expect(move(ROWS, "agent 1", "next-row", 3, 0)).toBe("agent 1");
    expect(move(ROWS, "group a", "next-waiting", 3, 2)).toBe("agent 4");
    expect(move(ROWS, "agent 4", "next-waiting", 3, -1)).toBe("agent 2");
    expect(move(ROWS, "group a", "next-agent", 3, 3)).toBe("agent 3");
    expect(move(ROWS, "agent 4", "previous-agent", 3, 2)).toBe("agent 2");
    expect(move(ROWS, "agent 1", "page-down", 2, 2)).toBe("agent 4");
  });
});

describe("keepSelection", () => {
  const without = (...keys: string[]) =>
    ROWS.filter((r) => !keys.includes(r.key));

  test("no selection stays none", () => {
    expect(keepSelection(ROWS, ROWS, undefined)).toBeUndefined();
  });

  test("the selection follows its row to a new place", () => {
    const reordered = [...ROWS].reverse();
    expect(keepSelection(ROWS, reordered, "agent 2")).toBe("agent 2");
  });

  test("a folded group's header takes the selection", () => {
    expect(keepSelection(ROWS, without("agent 3", "agent 4"), "agent 4")).toBe(
      "group b",
    );
    expect(keepSelection(ROWS, without("agent 1", "agent 2"), "agent 1")).toBe(
      "group a",
    );
  });

  test("otherwise the next agent of the group takes it, or its last agent", () => {
    expect(keepSelection(ROWS, without("agent 1"), "agent 1")).toBe("agent 2");
    expect(keepSelection(ROWS, without("agent 4"), "agent 4")).toBe("agent 3");
    // Not the header of the next group.
    expect(keepSelection(ROWS, without("agent 2"), "agent 2")).toBe("agent 1");
  });

  test("without the group, the nearest row that still shows takes it", () => {
    // The group went with its last agent.
    const lone = ROWS.slice(0, 5);
    expect(keepSelection(lone, ROWS.slice(0, 3), "agent 3")).toBe("agent 2");
  });

  test("rows that came above do not move it away", () => {
    // An older page of a conversation: a result block at the top went into
    // its call's block, which came with the page, as did a run above it.
    const block = (key: string, group = ""): ShownRow => ({
      key,
      header: key.startsWith("run"),
      waiting: false,
      prompt: false,
      group,
    });
    const before = [block("result"), block("reply 1"), block("reply 2")];
    const after = [
      block("run 9", "run 9"),
      block("call 1", "run 9"),
      block("call 2"),
      block("reply 1"),
      block("reply 2"),
    ];
    expect(keepSelection(before, after, "result")).toBe("reply 1");
  });

  test("while no rows show, the selection waits for them", () => {
    expect(keepSelection(ROWS, [], "agent 1")).toBe("agent 1");
    // A page that just loaded, with the selection that it saved.
    expect(keepSelection([], ROWS, "agent 3")).toBe("agent 3");
  });
});

test("a palette entry stays when it contains every typed word", () => {
  expect(matchesWords("Workspace: storm · dashboard", "dash STORM")).toBe(true);
  expect(matchesWords("Workspace: storm · dashboard", "storm agent-1")).toBe(
    false,
  );
  expect(matchesWords("Theme: Dark", "  ")).toBe(true);
});

test("the palette marks every place of every typed word, ignoring case", () => {
  const marked = (text: string, typed: string) =>
    matchRuns(text, typed)
      .map((run) => (run.match ? `[${run.text}]` : run.text))
      .join("");
  expect(marked("review Reviews", "rev")).toBe("[rev]iew [Rev]iews");
  // Overlapping and touching words make one run.
  expect(marked("abcd", "abc bcd")).toBe("[abcd]");
  expect(marked("storm · dashboard", "dash STORM")).toBe(
    "[storm] · [dash]board",
  );
  expect(marked("Theme: Dark", "")).toBe("Theme: Dark");
  expect(matchRuns("", "rev")).toEqual([]);
});

describe("filterHelp", () => {
  const sample: Table = [
    {
      title: "Windows",
      context: "everywhere",
      commands: [
        {
          name: "split-window-right",
          label: "Split the window side by side",
          keys: ["C-x 3"],
        },
        {
          name: "delete-window",
          label: "Close this window",
          keys: ["C-x 0"],
        },
      ],
    },
    {
      title: "List",
      context: "list",
      commands: [
        {
          name: "mark-unread",
          label: "Mark unread and go back",
          keys: ["S u"],
        },
      ],
    },
  ];
  const notes = [
    "In a search field, RET goes back to the list and keeps the search.",
    "Prefix arguments: C-u (4).",
  ];

  test("returns everything unchanged when the query is blank", () => {
    expect(filterHelp(sample, notes, "   ")).toEqual({
      sections: sample,
      notes,
    });
  });

  test("matches across section title, keys, label, and command name, dropping empty sections", () => {
    // Section title + label word across different fields
    const byWindow = filterHelp(sample, notes, "window split");
    expect(byWindow.sections.map((s) => s.title)).toEqual(["Windows"]);
    expect(byWindow.sections[0]?.commands.map((c) => c.name)).toEqual([
      "split-window-right",
    ]);
    expect(byWindow.notes).toEqual([]);

    // Key binding match (multi-key sequence matches exact key phrase, not stray letters)
    const byKey = filterHelp(sample, notes, "c-x 0");
    expect(
      byKey.sections.flatMap((s) => s.commands.map((c) => c.name)),
    ).toEqual(["delete-window"]);
    expect(byKey.keyPhrase).toBe("c-x 0");

    // Prefix key sequence such as "S u" matches only that binding, not other commands containing s and u
    const bySeq = filterHelp(sample, notes, "s u");
    expect(
      bySeq.sections.flatMap((s) => s.commands.map((c) => c.name)),
    ).toEqual(["mark-unread"]);
    expect(bySeq.keyPhrase).toBe("s u");

    // Command name match (with hyphen not present in label)
    const byName = filterHelp(sample, notes, "mark-unread");
    expect(byName.sections.map((s) => s.title)).toEqual(["List"]);
    expect(byName.sections[0]?.commands.map((c) => c.name)).toEqual([
      "mark-unread",
    ]);
  });

  test("filters notes alongside sections and returns empty lists when nothing matches", () => {
    const noteOnly = filterHelp(sample, notes, "prefix c-u");
    expect(noteOnly.sections).toEqual([]);
    expect(noteOnly.notes).toEqual(["Prefix arguments: C-u (4)."]);

    expect(filterHelp(sample, notes, "zzzz-no-match")).toEqual({
      sections: [],
      notes: [],
    });
  });
});

describe("STATUS and STATUS_LOG key tables", () => {
  for (const [label, table] of [
    ["STATUS", STATUS],
    ["STATUS_LOG", STATUS_LOG],
  ] as const) {
    test(`${label}: zero key problems and valid key sequences`, () => {
      expect(keyProblems(table)).toEqual([]);
      const sequences = table.flatMap((s) => s.commands.flatMap((c) => c.keys));
      expect(sequences.filter((k) => !isKeySequence(k))).toEqual([]);
      const commands = (table as Table).flatMap((s) => s.commands);
      const byName = new Map(commands.map((c) => [c.name, c]));
      expect(commands.filter((c) => byName.get(c.name) !== c)).toEqual([]);
    });
  }

  test("STATUS keys reach navigation, inline log, popout, copy link, wrap, follow, editor, restart, and close", () => {
    const list: Context[] = ["list", "everywhere"];
    expect(feed(STATUS, ["n"], list)).toMatchObject({ command: "next-row" });
    expect(feed(STATUS, ["p"], list)).toMatchObject({
      command: "previous-row",
    });
    expect(feed(STATUS, ["RET"], list)).toMatchObject({ command: "open-log" });
    expect(feed(STATUS, ["o"], list)).toMatchObject({
      command: "open-link",
    });
    expect(feed(STATUS, ["M-RET"], list)).toMatchObject({
      command: "open-log-other-window",
    });
    expect(feed(STATUS, ["g"], list)).toMatchObject({ command: "reload" });
    expect(feed(STATUS, ["/"], list)).toMatchObject({ command: "search" });
    expect(feed(STATUS, ["f"], list)).toMatchObject({
      command: "toggle-follow",
    });
    expect(feed(STATUS, ["t", "w"], list)).toMatchObject({
      command: "toggle-wrap",
    });
    expect(feed(STATUS, ["W"], list)).toMatchObject({ command: "toggle-wrap" });
    expect(feed(STATUS, ["C-c", "'"], list)).toMatchObject({
      command: "open-in-editor",
    });
    expect(feed(STATUS, ["w", "I"], list)).toMatchObject({
      command: "copy-log-link",
    });
    expect(feed(STATUS, ["R"], list)).toMatchObject({
      command: "restart-component",
    });
    expect(feed(STATUS, ["q"], list)).toMatchObject({ command: "close-log" });
    expect(feed(STATUS, ["←"], list)).toMatchObject({ command: "scroll-left" });
    expect(feed(STATUS, ["→"], list)).toMatchObject({
      command: "scroll-right",
    });
    expect(feed(STATUS, ["0"], list)).toMatchObject({
      command: "all-machines",
    });
    expect(feed(STATUS, ["m"], list)).toMatchObject({
      command: "pick-machine",
    });
    expect(feed(STATUS, ["TAB"], list)).toMatchObject({
      command: "toggle-metrics",
    });
    expect(feed(STATUS, ["t", "m"], list)).toMatchObject({
      command: "toggle-metrics",
    });
    expect(feed(STATUS, ["t", "l"], list)).toMatchObject({
      command: "toggle-load-mode",
    });
    expect(feed(STATUS, ["t", "r"], list)).toMatchObject({
      command: "metrics-range",
    });
    expect(feed(STATUS, ["1"], list)).toMatchObject({
      command: "metrics-range-15m",
    });
    expect(feed(STATUS, ["5"], list)).toMatchObject({
      command: "metrics-range-7d",
    });
    expect(feed(STATUS, ["+"], list)).toMatchObject({
      command: "metrics-zoom-in",
    });
    expect(feed(STATUS, ["-"], list)).toMatchObject({
      command: "metrics-zoom-out",
    });
  });

  test("STATUS_LOG keys reach follow, wrap, source, level, editor, copy link, and back", () => {
    const list: Context[] = ["list", "everywhere"];
    expect(feed(STATUS_LOG, ["f"], list)).toMatchObject({
      command: "toggle-follow",
    });
    expect(feed(STATUS_LOG, ["t", "w"], list)).toMatchObject({
      command: "toggle-wrap",
    });
    expect(feed(STATUS_LOG, ["s"], list)).toMatchObject({
      command: "cycle-source",
    });
    expect(feed(STATUS_LOG, ["l"], list)).toMatchObject({
      command: "cycle-level",
    });
    expect(feed(STATUS_LOG, ["C-c", "'"], list)).toMatchObject({
      command: "open-in-editor",
    });
    expect(feed(STATUS_LOG, ["w", "I"], list)).toMatchObject({
      command: "copy-log-link",
    });
    expect(feed(STATUS_LOG, ["q"], list)).toMatchObject({
      command: "back-to-status",
    });
  });
});

describe("windowLineTarget (C-M-, and C-M-.)", () => {
  test("steps down through top, center, and bottom without overshooting", () => {
    expect(windowLineTarget(null, 10, 20, "down")).toBe(10);
    expect(windowLineTarget(5, 10, 20, "down")).toBe(10);
    expect(windowLineTarget(10, 10, 20, "down")).toBe(15);
    expect(windowLineTarget(12, 10, 20, "down")).toBe(15);
    expect(windowLineTarget(15, 10, 20, "down")).toBe(20);
    expect(windowLineTarget(18, 10, 20, "down")).toBe(20);
    expect(windowLineTarget(20, 10, 20, "down")).toBe(20);
    expect(windowLineTarget(25, 10, 20, "down")).toBe(20);
  });

  test("steps up through bottom, center, and top without overshooting", () => {
    expect(windowLineTarget(null, 10, 20, "up")).toBe(20);
    expect(windowLineTarget(25, 10, 20, "up")).toBe(20);
    expect(windowLineTarget(20, 10, 20, "up")).toBe(15);
    expect(windowLineTarget(17, 10, 20, "up")).toBe(15);
    expect(windowLineTarget(15, 10, 20, "up")).toBe(10);
    expect(windowLineTarget(12, 10, 20, "up")).toBe(10);
    expect(windowLineTarget(10, 10, 20, "up")).toBe(10);
    expect(windowLineTarget(5, 10, 20, "up")).toBe(10);
  });

  test("handles short visible spans of 1, 2, and 3 lines", () => {
    expect(windowLineTarget(0, 0, 0, "up")).toBe(0);
    expect(windowLineTarget(0, 0, 0, "down")).toBe(0);
    expect(windowLineTarget(0, 0, 1, "down")).toBe(1);
    expect(windowLineTarget(1, 0, 1, "up")).toBe(0);
    expect(windowLineTarget(0, 0, 2, "down")).toBe(1);
    expect(windowLineTarget(1, 0, 2, "down")).toBe(2);
    expect(windowLineTarget(2, 0, 2, "up")).toBe(1);
    expect(windowLineTarget(1, 0, 2, "up")).toBe(0);
  });

  test("C-M-, and C-M-. name and bind in text fields and selectable text lists", () => {
    expect(keyName(press(",", { ctrlKey: true, altKey: true }))).toBe("C-M-,");
    expect(keyName(press(".", { ctrlKey: true, altKey: true }))).toBe("C-M-.");
    // macOS Option composes ≤ / ≥, resolved back via code.
    expect(
      keyName(press("≤", { ctrlKey: true, altKey: true, code: "Comma" })),
    ).toBe("C-M-,");
    expect(
      keyName(press("≥", { ctrlKey: true, altKey: true, code: "Period" })),
    ).toBe("C-M-.");
    const list: Context[] = ["list", "everywhere"];
    const text: Context[] = ["text", "everywhere"];
    for (const table of [CONVERSATION, TABLES.notes, STATUS, STATUS_LOG]) {
      expect(feed(table, ["C-M-,"], list)).toMatchObject({
        command: "goto-window-top-center-up",
      });
      expect(feed(table, ["C-M-."], list)).toMatchObject({
        command: "goto-window-top-center-down",
      });
    }
    expect(feed(OVERVIEW, ["C-M-,"], text)).toMatchObject({
      command: "goto-window-top-center-up",
    });
    expect(feed(OVERVIEW, ["C-M-."], text)).toMatchObject({
      command: "goto-window-top-center-down",
    });
  });

  test("M-w binds everywhere on every page, and C-w/C-y/M-y bind in text fields on every page", () => {
    const list: Context[] = ["list", "everywhere"];
    const text: Context[] = ["text", "everywhere"];
    for (const [section, table] of Object.entries(TABLES)) {
      if (section === "palette" || section.endsWith("-menu")) continue;
      expect(feed(table, ["M-w"], list)).toMatchObject({
        command: "kill-ring-save",
      });
      expect(feed(table, ["M-w"], text)).toMatchObject({
        command: "kill-ring-save",
      });
      expect(feed(table, ["C-w"], text)).toMatchObject({
        command: "kill-region",
      });
      expect(feed(table, ["C-y"], text)).toMatchObject({ command: "yank" });
      expect(feed(table, ["M-y"], text)).toMatchObject({
        command: "yank-pop",
      });
    }
  });
});
