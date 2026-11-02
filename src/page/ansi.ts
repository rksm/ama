// Renders pane text with colors. Herdr's `ansi` reads give the text with SGR
// escape sequences only, such as "\x1b[1m", "\x1b[38;5;33m", and
// "\x1b[38;2;10;200;10m", and lines that end in "\r\n". The parsing is pure,
// so tests can run it. The DOM part only turns its spans into nodes.
//
// The 16 base colors and the default colors are CSS variables, --ansi-0 to
// --ansi-15, --ansi-fg, and --ansi-bg, so they follow the page's theme.
// style.css defines them for every page. The 256 colors above 15 and true
// colors become RGB values.

/** A piece of text and the CSS declarations that style it, or "" for plain text. */
export interface Span {
  text: string;
  css: string;
}

/** The text attributes that the SGR sequences so far have set. */
interface Pen {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  inverse: boolean;
}

const PLAIN: Pen = {
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  strike: false,
  inverse: false,
};

// A CSI sequence, with its parameters captured when it is SGR (final "m");
// an OSC sequence, such as a title or a link; or any other escape.
const ESCAPE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds escape sequences
  /\x1b(?:\[([0-9;]*)m|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.?)/g;
// Control characters other than tab and newline, such as "\r" and bells.
// biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** Splits text with escape sequences into styled spans. Other escape sequences and control characters go. */
export function parseAnsi(text: string): Span[] {
  const spans: Span[] = [];
  let pen = PLAIN;
  const add = (piece: string) => {
    const clean = piece.replace(CONTROLS, "");
    if (!clean) return;
    const css = cssOf(pen);
    const last = spans.at(-1);
    if (last?.css === css) last.text += clean;
    else spans.push({ text: clean, css });
  };
  let from = 0;
  for (const match of text.matchAll(ESCAPE)) {
    add(text.slice(from, match.index));
    from = match.index + match[0].length;
    if (match[1] !== undefined) pen = applySgr(pen, match[1]);
  }
  add(text.slice(from));
  return spans;
}

/** The pen after one SGR sequence's parameters, such as "1;38;5;33". */
function applySgr(pen: Pen, params: string): Pen {
  // An empty parameter means 0, so "\x1b[m" resets too.
  const codes = params.split(";").map(Number);
  const next = { ...pen };
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i] ?? 0;
    if (code === 0) Object.assign(next, PLAIN);
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 9) next.strike = true;
    else if (code === 22) next.bold = next.dim = false;
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code === 29) next.strike = false;
    else if (code >= 30 && code <= 37) next.fg = baseColor(code - 30);
    else if (code >= 90 && code <= 97) next.fg = baseColor(code - 90 + 8);
    else if (code === 39) next.fg = null;
    else if (code >= 40 && code <= 47) next.bg = baseColor(code - 40);
    else if (code >= 100 && code <= 107) next.bg = baseColor(code - 100 + 8);
    else if (code === 49) next.bg = null;
    else if (code === 38 || code === 48) {
      // 38;5;n picks one of 256 colors, 38;2;r;g;b a true color. 48 does
      // the same for the background.
      const mode = codes[i + 1];
      const size = mode === 5 ? 1 : mode === 2 ? 3 : 0;
      const values = codes.slice(i + 2, i + 2 + size);
      i += 1 + size;
      if (!size || values.length < size || !values.every(isByte)) continue;
      const color =
        size === 1 ? color256(values[0] ?? 0) : `rgb(${values.join(", ")})`;
      if (code === 38) next.fg = color;
      else next.bg = color;
    }
  }
  return next;
}

const baseColor = (n: number) => `var(--ansi-${n})`;
const isByte = (v: number) => Number.isInteger(v) && v >= 0 && v <= 255;

/** One of the 256 colors: the 16 base colors, a 6×6×6 cube, and 24 grays. */
function color256(n: number): string {
  if (n < 16) return baseColor(n);
  if (n >= 232) {
    const gray = 8 + (n - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  const cube = n - 16;
  const r = level(Math.floor(cube / 36));
  const g = level(Math.floor(cube / 6) % 6);
  const b = level(cube % 6);
  return `rgb(${r}, ${g}, ${b})`;
}

function cssOf(pen: Pen): string {
  let { fg, bg } = pen;
  if (pen.inverse) [fg, bg] = [bg ?? "var(--ansi-bg)", fg ?? "var(--ansi-fg)"];
  const lines = [
    pen.underline && "underline",
    pen.strike && "line-through",
  ].filter(Boolean);
  return [
    fg && `color: ${fg}`,
    bg && `background: ${bg}`,
    pen.bold && "font-weight: bold",
    pen.dim && "opacity: 0.6",
    pen.italic && "font-style: italic",
    lines.length > 0 && `text-decoration: ${lines.join(" ")}`,
  ]
    .filter(Boolean)
    .join("; ");
}

/** Replaces the children of `el` with `text`: plain text nodes and styled spans, never HTML. */
export function renderAnsi(el: HTMLElement, text: string): void {
  const nodes = document.createDocumentFragment();
  for (const span of parseAnsi(text)) {
    if (!span.css) {
      nodes.append(span.text);
      continue;
    }
    const node = document.createElement("span");
    node.style.cssText = span.css;
    node.textContent = span.text;
    nodes.append(node);
  }
  el.replaceChildren(nodes);
}
