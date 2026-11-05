// The completion of commands in the prompt box (BRIEF.org, "Agent actions").
// A "/", or a "$" for Codex's skills, at the start of the prompt or after a
// space shows the agent's matching commands in a list above the box. The
// list keeps its keys while it shows, as the palette does: ↑, ↓, C-p, and
// C-n move, TAB and RET complete, and ESC and C-g close it. RET on a word
// that already names the selected command sends the prompt as usual.
//
// The server asks the agent's program for its commands (programs.ts), which
// can take a few seconds, so the list loads once the box has the focus.

import type { AgentCommand } from "../server/programs.ts";

/** The command word around the cursor: "/…" or "$…", at the start of the prompt or after a space. */
export function commandWord(
  text: string,
  cursor: number,
): { start: number; end: number; word: string } | null {
  const before = text.slice(0, cursor);
  const word = /(?:^|\s)([/$]\S*)$/.exec(before)?.[1];
  if (word === undefined) return null;
  const rest = /^\S*/.exec(text.slice(cursor))?.[0] ?? "";
  return { start: cursor - word.length, end: cursor + rest.length, word };
}

/**
 * The commands that a word matches, fuzzily: those with its sigil whose name
 * holds the rest of the word's letters in order, in any case, such as
 * "/delcl" for "/delegate-to-claude". The best come first (see rank).
 */
export function matching(
  commands: AgentCommand[],
  word: string,
): AgentCommand[] {
  const typed = word.slice(1).toLowerCase();
  const ranked = commands.flatMap((command) => {
    if (command.name[0] !== word[0]) return [];
    const at = rank(command.name.slice(1).toLowerCase(), typed);
    return at === null ? [] : [{ command, at }];
  });
  // The sort is stable, so equal ranks keep the program's order.
  return ranked.sort((a, b) => a.at - b.at).map((r) => r.command);
}

/**
 * How well a name matches the typed letters, lower is better, or null when
 * it does not hold them in order: 0 when it starts with them, 1 when it
 * holds them together, and else 2 plus how far apart they lie.
 */
function rank(name: string, typed: string): number | null {
  if (name.startsWith(typed)) return 0;
  if (name.includes(typed)) return 1;
  // The closest run of the letters, from each place the first one appears.
  let closest = Number.POSITIVE_INFINITY;
  const [head = "", ...tail] = typed;
  for (
    let start = name.indexOf(head);
    start >= 0;
    start = name.indexOf(head, start + 1)
  ) {
    let at = start;
    for (const letter of tail) {
      at = name.indexOf(letter, at + 1);
      if (at < 0) break;
    }
    // A later start leaves less of the name, so it fails too.
    if (at < 0) break;
    closest = Math.min(closest, at - start);
  }
  return closest === Number.POSITIVE_INFINITY ? null : 2 + closest;
}

export interface CommandMenu {
  /** The list. The panel puts it above the prompt box. */
  node: HTMLElement;
  /** Forgets the loaded commands, for another agent, and closes the list. */
  reset(): void;
}

/**
 * Adds the completion to a prompt box. `load` fetches the commands of the
 * agent that the box is for, or returns null without an agent.
 */
export function createCommandMenu(
  box: HTMLTextAreaElement,
  load: () => Promise<AgentCommand[]> | null,
): CommandMenu {
  const node = document.createElement("div");
  node.className = "command-menu";
  node.setAttribute("role", "listbox");
  node.setAttribute("aria-label", "Commands");
  node.hidden = true;

  /** The agent's commands once they arrived, or why they did not. */
  let commands: AgentCommand[] | null = null;
  let failure = "";
  let loading: Promise<unknown> | null = null;
  /** The list's commands, and the selected one. */
  let shown: AgentCommand[] = [];
  let selected = 0;

  function fetchCommands(): void {
    if (commands || failure || loading) return;
    const request = load();
    if (!request) return;
    const settled = request.then(
      (list) => {
        if (loading === settled) commands = list;
      },
      (err) => {
        if (loading === settled)
          failure = `Could not list the commands: ${err instanceof Error ? err.message : err}`;
      },
    );
    loading = settled;
    void settled.then(() => {
      if (loading === settled) update();
    });
  }

  function close(): void {
    node.hidden = true;
    shown = [];
  }

  /** A row of the list. Names and descriptions come from the agent's program, so they go in as text. */
  function row(name: string, description: string, index: number): HTMLElement {
    const option = document.createElement("div");
    option.setAttribute("role", "option");
    option.dataset.index = String(index);
    const label = document.createElement("span");
    label.className = "name";
    label.textContent = name;
    const about = document.createElement("span");
    about.className = "description";
    about.textContent = description;
    // A note, such as "Loading the commands…", has no name.
    option.append(...(name ? [label] : []), about);
    return option;
  }

  /** Shows the commands that the word at the cursor matches, or closes the list. */
  function update(): void {
    const found =
      document.activeElement === box && box.selectionStart === box.selectionEnd
        ? commandWord(box.value, box.selectionStart)
        : null;
    if (found) fetchCommands();
    shown = found && commands ? matching(commands, found.word) : [];
    // Until the commands arrive, the list says why it is empty.
    const waiting = found && !commands && (loading || failure);
    const note = waiting ? failure || "Loading the commands…" : "";
    node.replaceChildren(
      ...(note
        ? [row("", note, -1)]
        : shown.map((c, i) => row(c.name, c.description, i))),
    );
    node.hidden = !note && !shown.length;
    select(0);
  }

  function select(index: number): void {
    selected = Math.max(0, Math.min(index, shown.length - 1));
    for (const option of node.children) {
      const on =
        option instanceof HTMLElement &&
        option.dataset.index === String(selected);
      option.setAttribute("aria-selected", String(on));
      if (on) option.scrollIntoView({ block: "nearest" });
    }
  }

  /** Puts the selected command in place of the word, with a space after it. */
  function complete(found: { start: number; end: number }): void {
    const command = shown[selected];
    if (command) {
      box.setSelectionRange(found.start, found.end);
      // insertText keeps the box's undo history and sends the input event
      // that OverType redraws on.
      document.execCommand("insertText", false, `${command.name} `);
    }
    close();
  }

  box.addEventListener("focus", fetchCommands);
  box.addEventListener("input", update);
  box.addEventListener("blur", close);
  box.addEventListener("keydown", (e) => {
    if (node.hidden) return;
    // The cursor may have left the word, such as on ←.
    const found = commandWord(box.value, box.selectionStart);
    if (!found) return close();
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    const some = shown.length > 0;
    let handled = true;
    if (e.key === "Escape" || isCtrl(e, "g")) close();
    else if (!some) handled = false;
    else if (e.key === "ArrowDown" || isCtrl(e, "n")) select(selected + 1);
    else if (e.key === "ArrowUp" || isCtrl(e, "p")) select(selected - 1);
    else if (e.key === "Tab" && plain) complete(found);
    else if (e.key === "Enter" && plain) {
      // A word that already names the command sends, as RET does without the list.
      if (found.word === shown[selected]?.name) {
        close();
        handled = false;
      } else complete(found);
    } else handled = false;
    if (handled) e.preventDefault();
  });
  // A click picks a command. The box keeps the focus.
  node.addEventListener("mousedown", (e) => e.preventDefault());
  node.addEventListener("click", (e) => {
    const option = (e.target as Element).closest<HTMLElement>("[data-index]");
    const index = Number(option?.dataset.index ?? -1);
    const found = commandWord(box.value, box.selectionStart);
    if (index < 0 || !found) return;
    select(index);
    complete(found);
  });

  return {
    node,
    reset() {
      commands = null;
      failure = "";
      loading = null;
      close();
    },
  };
}

function isCtrl(e: KeyboardEvent, key: string): boolean {
  return e.ctrlKey && !e.altKey && !e.metaKey && e.key === key;
}
