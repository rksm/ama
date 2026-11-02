// Renders pane text with colors. Herdr's `ansi` reads give the text with SGR
// escape sequences only, such as "\x1b[1m", "\x1b[38;5;33m", and
// "\x1b[38;2;10;200;10m", and lines that end in "\r\n". A stub until the
// renderer lands.

/** Replaces the children of `el` with `text`: plain text nodes and styled spans, never HTML. */
export function renderAnsi(el: HTMLElement, text: string): void {
  el.textContent = text.replaceAll("\r\n", "\n");
}
