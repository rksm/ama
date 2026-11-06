// Reads what Claude Code, Codex, or Pi shows in its pane, from an ANSI read
// of the visible screen: the prompt box, the rewind menu and its selected
// row, and what the program asks after a pick. The stop and rewind routes
// (rewind.ts) read the screen before each key that they cannot take back.
//
// The colors tell a dimmed hint from typed text: all three programs draw a
// hint or a suggestion with SGR 2 (dim). docs/rewind.org, "Results of the
// live tests", describes each screen, and fixtures/screens/ keeps them.
// Each reader matches one program version's layout: Claude Code 2.1.318,
// Codex 0.166.0, and Pi 1.5.0.

import type { Program } from "./programs.ts";

export type Screen =
  /** The prompt box. `text` is what it shows, or "" when it is empty or shows a dimmed hint. */
  | { kind: "box"; text: string }
  /** The list of prompts to rewind to, and the row that the program marks. */
  | { kind: "menu"; selected: Row | null }
  /**
   * What the program asks after a pick: Claude's options, with the message
   * it quotes, or Pi's question whether to summarize the branch.
   */
  | { kind: "choices"; message: string | null; choices: Choice[] }
  | { kind: "unknown" };

/**
 * A menu row, and which part of the prompt it shows. Claude and Pi cut a
 * long row at its end, so it shows the prompt's start: Claude ends such a
 * row with "…", and Pi cuts it at the pane's edge. Codex shows the end of
 * a prompt taller than the pane.
 */
export interface Row {
  text: string;
  part: "all" | "start" | "end";
}

export interface Choice {
  label: string;
  /** The key that picks it, such as "2" in Claude's numbered options, or null. */
  key: string | null;
  selected: boolean;
}

/** A run of characters with the same style. */
interface Span {
  text: string;
  dim: boolean;
  reverse: boolean;
}

interface Line {
  spans: Span[];
  /** The text without styles. */
  text: string;
}

export function readScreen(program: Program, ansi: string): Screen {
  // Herdr's read holds the pane's rows, without a newline after the last.
  const lines = ansi
    .replace(/\r?\n$/, "")
    .split("\n")
    .map(parseLine);
  const read = { claude: readClaude, codex: readCodex, pi: readPi }[program];
  return read(lines) ?? { kind: "unknown" };
}

/**
 * Codex's reason when it refused the last pick, such as for a steer, or
 * null. Codex then puts the prompt into its box anyway, so only this note
 * tells a refusal from a rewind. The newer of the two notes counts.
 */
export function codexRefusal(ansi: string): string | null {
  const notes = ansi
    .split("\n")
    .map((line) => parseLine(line).text.trim())
    .filter(
      (text) =>
        text.startsWith("■ Failed to edit the selected prompt") ||
        text.startsWith("• Conversation reverted to this point"),
    );
  const last = notes.at(-1);
  return last?.startsWith("■") ? last.slice(2) : null;
}

/**
 * Claude shows its menu below a line of "▔". Its list marks the selected
 * row with "❯" and ends with "(current)". After a pick, it quotes the
 * message in lines that start with "│", up to four, and numbers its options.
 * The prompt box sits between two lines of "─", after "❯". The upper line
 * ends with the session's title when it has one, such as a fork's:
 * "──── Load test setup ⑂ back to load testing ─".
 */
function readClaude(lines: Line[]): Screen | null {
  const top = lines.findLastIndex((l) => /^▔+$/.test(l.text.trim()));
  if (top >= 0) {
    const menu = lines.slice(top + 1).map((l) => l.text.trim());
    if (menu.some((t) => t.startsWith("Confirm you want to restore"))) {
      const quote = menu
        .filter((t) => t.startsWith("│"))
        .map((t) => t.slice(1).trim())
        .filter((t) => !/^\(.+ ago\)$/.test(t));
      const choices = menu.flatMap((t) => {
        const m = t.match(/^(❯\s+)?(?:[↑↓]\s+)?(\d+)\.\s+(.+)$/);
        return m
          ? [{ label: m[3] ?? "", key: m[2] ?? null, selected: !!m[1] }]
          : [];
      });
      return { kind: "choices", message: quote.join("\n"), choices };
    }
    const row = menu.find((t) => t.startsWith("❯ "))?.slice(2);
    if (row === undefined) return { kind: "menu", selected: null };
    return {
      kind: "menu",
      selected: row.endsWith("…")
        ? { text: row.slice(0, -1), part: "start" }
        : { text: row, part: "all" },
    };
  }
  const rules = ruleLines(lines, /^─{20,}.*─$/);
  const [start, end] = rules.slice(-2);
  if (start === undefined || end === undefined) return null;
  const box = lines.slice(start + 1, end);
  if (!box[0]?.text.startsWith("❯")) return null;
  return { kind: "box", text: boxText(box, "❯ ") };
}

/**
 * Codex's prompt box starts at its last line that starts with "›" and ends
 * above its footer: a blank line, the status line, and the key hints, the
 * screen's last two lines. The box's further lines start with two spaces,
 * or are blank between paragraphs. Codex also marks each prompt in its
 * history with "›", so a "›" line above other lines is no box. Another
 * view, such as an approval, takes the place of the box and its status
 * line, whose items Codex joins with " · ". An approval's rows start with
 * "›" too, so the box needs the status line.
 *
 * Esc Esc opens "Browsing transcript", which marks the selected prompt's
 * text in reverse video and shows it whole, unless it is taller than the
 * pane: then the pane shows its end at the top.
 */
function readCodex(lines: Line[]): Screen | null {
  if (lines.some((l) => l.text.includes("Browsing transcript"))) {
    const marked = lines.flatMap((l, i) => {
      const text = l.spans
        .filter((s) => s.reverse)
        .map((s) => s.text)
        .join("");
      return text.trim() ? [{ i, text: text.trim() }] : [];
    });
    if (!marked.length) return { kind: "menu", selected: null };
    const text = marked.map((m) => m.text).join("\n");
    const part = marked[0]?.i === 0 ? "end" : "all";
    return { kind: "menu", selected: { text, part } };
  }
  const start = lines.findLastIndex((l) => l.text.startsWith("›"));
  const box = lines.slice(start, -2);
  if (
    start < 0 ||
    !box.length ||
    box.slice(1).some((l) => l.text.trim() && !l.text.startsWith("  ")) ||
    !lines.at(-2)?.text.includes(" · ")
  ) {
    return null;
  }
  return { kind: "box", text: boxText(box, "› ") };
}

/**
 * Pi's prompt box sits between its last two lines of "─"; the upper one
 * reads "── Working ──" during a turn. /tree shows "Session Tree" and marks
 * the selected row with "›". After a pick, Pi asks "Summarize branch?" and
 * marks the selected answer with "→".
 */
function readPi(lines: Line[]): Screen | null {
  const texts = lines.map((l) => l.text.trim());
  const question = texts.indexOf("Summarize branch?");
  if (question >= 0) {
    // The answers end at the hint line "↑↓ navigate  enter select …".
    const hint = texts.findIndex(
      (t, i) => i > question && t.includes("navigate"),
    );
    const choices = texts
      .slice(question + 1, hint < 0 ? undefined : hint)
      .filter((t) => t)
      .map((t) => ({
        label: t.replace(/^→\s*/, ""),
        key: null,
        selected: t.startsWith("→"),
      }));
    return { kind: "choices", message: null, choices };
  }
  if (texts.includes("Session Tree")) {
    const index = lines.findIndex((l) => l.text.startsWith("›"));
    const line = lines[index];
    if (!line) return { kind: "menu", selected: null };
    // A row is "› ", the tree's lines, "• " on the active branch, then
    // "user: " and the prompt's lines joined by spaces.
    const text = line.text.replace(/^›[\s│├└⊟⊞─•]*(user:\s)?/, "").trimEnd();
    const width = Math.max(...lines.map((l) => l.text.trimEnd().length));
    const cut = line.text.trimEnd().length >= width - 1;
    return { kind: "menu", selected: { text, part: cut ? "start" : "all" } };
  }
  const [start, end] = ruleLines(lines, /^──.*─$/).slice(-2);
  if (start === undefined || end === undefined) return null;
  return { kind: "box", text: boxText(lines.slice(start + 1, end), "") };
}

/** The indexes of the lines whose text is a horizontal rule. */
function ruleLines(lines: Line[], rule: RegExp): number[] {
  return lines.flatMap((l, i) => {
    const text = l.text.trim();
    return text.length >= 20 && rule.test(text) ? [i] : [];
  });
}

/**
 * The text of a prompt box's lines, without the marker in front of the
 * first line, such as "❯ ", and the indent of as many spaces in front of the
 * others. "" when the box shows only dimmed text, such as a placeholder or a
 * suggestion.
 */
function boxText(box: Line[], marker: string): string {
  const typed = box
    .flatMap((l) => l.spans)
    .some((s) => !s.dim && s.text.replace(marker.trim(), "").trim() !== "");
  if (!typed) return "";
  return box
    .map((l) => l.text.slice(marker.length).trimEnd())
    .join("\n")
    .trim();
}

/**
 * Splits a line of Herdr's ANSI text into spans. Herdr writes SGR sequences
 * only. The color codes 38 and 48 take arguments, such as "38;2;r;g;b",
 * which must not count as codes of their own: its 2 is not dim.
 */
function parseLine(ansi: string): Line {
  const spans: Span[] = [];
  let dim = false;
  let reverse = false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences start with ESC
  for (const part of ansi.replace(/\r$/, "").split(/(\x1b\[[0-9;:]*m)/)) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences start with ESC
    const sgr = part.match(/^\x1b\[([0-9;:]*)m$/);
    if (!sgr) {
      if (part) spans.push({ text: part, dim, reverse });
      continue;
    }
    const codes = (sgr[1] ?? "").split(/[;:]/).map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) dim = reverse = false;
      else if (code === 2) dim = true;
      else if (code === 22) dim = false;
      else if (code === 7) reverse = true;
      else if (code === 27) reverse = false;
      else if (code === 38 || code === 48 || code === 58)
        i += codes[i + 1] === 5 ? 2 : 4;
    }
  }
  return { spans, text: spans.map((s) => s.text).join("") };
}
