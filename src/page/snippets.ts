// A snippet's fields in the prompt box (BRIEF.org, "Snippets"), as
// yasnippet's in Emacs. insert() puts a snippet's text in and selects its
// first field, so typing replaces the default. While the fields are active,
// the box keeps these keys, as the completion's list keeps its own: TAB
// moves to the next field, S-TAB to the previous one, and ESC and C-g end
// the snippet and keep its text. TAB after the last field puts the cursor at
// the exit, $0 or the end of the snippet, which ends the snippet too. So
// does an edit outside the fields, and any change of the box's text that is
// no edit, such as a sent prompt or another agent's draft.
//
// A textarea knows no ranges, so each input event is compared with the text
// before it, and the stops move with the edit (trackEdit). A mirror then
// gets its field's text. The fields show as marks in OverType's copy of the
// text, drawn again after each redraw, as Copilot's suggestion is.

import {
  expand,
  resize,
  type Snippet,
  type Stop,
  tabOrder,
  trackEdit,
} from "../view/snippets.ts";

export interface SnippetFields {
  /** Puts the snippet in place of the box's text from `start` to `end`, and selects its first field. */
  insert(snippet: Snippet, start: number, end: number): void;
  /** Moves to the next field, or after the last one to the exit. */
  next(): void;
  /** Ends the snippet and keeps its text. */
  end(): void;
  /** Whether a snippet's fields are active. */
  active(): boolean;
  /** The current field's place and values, when it offers values. */
  choice(): { start: number; end: number; values: string[] } | null;
  /** Whether an input event comes from a mirror that takes its field's text. */
  syncing(): boolean;
  /** The box's keys while a snippet's fields are active. Prevents the default of each key that it takes. */
  keydown(e: KeyboardEvent): void;
  /** Draws the fields' marks into OverType's copy of the text, after OverType redrew it. */
  draw(): void;
}

/**
 * Adds snippet fields to a prompt box. `preview` is OverType's copy of the
 * box's text. `onMove` runs after the cursor moved to a field or the exit.
 */
export function createSnippetFields(options: {
  box: HTMLTextAreaElement;
  preview: HTMLElement;
  onMove: () => void;
  mark?: () => void;
}): SnippetFields {
  const { box, preview } = options;
  /**
   * The snippet whose fields are active: its stops, their indexes in TAB's
   * order, the place in that order of the current field, and the box's text
   * after the last edit that the stops followed.
   */
  let active: {
    stops: Stop[];
    order: number[];
    at: number;
    text: string;
  } | null = null;
  let syncing = false;

  /** The current field, unless the box's text changed without an edit, which ends the snippet. */
  function current(): Stop | undefined {
    if (active && box.value !== active.text) end();
    return active?.stops[active.order[active.at] ?? -1];
  }

  function end(): void {
    active = null;
    draw();
  }

  /**
   * Puts `text` in place of a range, as an edit: execCommand keeps the box's
   * undo history and sends the input event that OverType redraws on.
   */
  function replace(start: number, end: number, text: string): void {
    box.setSelectionRange(start, end);
    if (text) document.execCommand("insertText", false, text);
    else if (start !== end) document.execCommand("delete");
  }

  /** Selects the stop at a place in TAB's order. The exit ends the snippet. */
  function go(at: number): void {
    const stop = active?.stops[active.order[at] ?? -1];
    if (!active || !stop) return;
    active.at = at;
    box.setSelectionRange(stop.start, stop.end);
    if (stop.n === 0) active = null;
    draw();
    options.onMove();
  }

  function draw(): void {
    preview.querySelector(".snippet-layer")?.remove();
    // A mirror's edit redraws too, before the stops follow it.
    if (syncing || !current() || !active) return;
    // The layer repeats the box's text unseen, so
    // each mark lies on its field.
    const layer = document.createElement("span");
    layer.className = "snippet-layer";
    let from = 0;
    for (const stop of active.stops) {
      if (stop.n === 0) continue;
      const mark = document.createElement("span");
      mark.className = "snippet-field";
      mark.textContent = active.text.slice(stop.start, stop.end);
      layer.append(active.text.slice(from, stop.start), mark);
      from = stop.end;
    }
    layer.append(active.text.slice(from));
    preview.append(layer);
  }

  /**
   * Gives each mirror its field's text, after an edit that left the box
   * with `text`. It runs in a microtask after the edit's input event: Chrome
   * runs no execCommand inside the input event of another one, such as a
   * pick from the completion's list or a yank. The snippet may have ended at
   * its exit by then, so it takes the stops, which still fit the text.
   */
  function syncMirrors(stops: Stop[], text: string): void {
    if (box.value !== text) return;
    // The mirrors' edits move the cursor. It goes back to its place in the
    // stop that holds it: the current field, or the exit.
    const [from, to] = [box.selectionStart, box.selectionEnd];
    const holds = (stop: Stop | undefined) =>
      stop !== undefined &&
      !stop.mirror &&
      stop.start <= from &&
      to <= stop.end;
    const field = active?.stops[active.order[active.at] ?? -1];
    const home = holds(field) ? field : stops.findLast(holds);
    const inHome = home ? [from - home.start, to - home.start] : null;
    /** The text of a stop's field. A field's own is its text. */
    const fieldText = (stop: Stop) => {
      const field = stops.find((s) => s.n === stop.n && !s.mirror) ?? stop;
      return box.value.slice(field.start, field.end);
    };
    syncing = true;
    for (const [i, stop] of stops.entries()) {
      const value = fieldText(stop);
      if (!stop.mirror || box.value.slice(stop.start, stop.end) === value)
        continue;
      replace(stop.start, stop.end, value);
      resize(stops, i, value.length - (stop.end - stop.start));
    }
    syncing = false;
    // A mirror's edit that the browser refused leaves the stops off their
    // text.
    const fits = stops.every(
      (stop) => box.value.slice(stop.start, stop.end) === fieldText(stop),
    );
    if (box.value !== text && home && inHome && fits)
      box.setSelectionRange(
        home.start + (inHome[0] ?? 0),
        home.start + (inHome[1] ?? 0),
      );
    if (active?.stops !== stops) return;
    active.text = box.value;
    if (fits) draw();
    else end();
  }

  box.addEventListener("input", () => {
    if (!active || syncing) return;
    // The edit ends at the cursor, and the text after it is as before. That
    // tells a character typed at the end of a field from the same character
    // typed after it, which a comparison of the texts alone cannot.
    const [old, now, cursor] = [active.text, box.value, box.selectionEnd];
    const oldEnd = old.length - (now.length - cursor);
    if (oldEnd < 0 || old.slice(oldEnd) !== now.slice(cursor)) return end();
    let start = 0;
    const most = Math.min(oldEnd, cursor);
    while (start < most && old[start] === now[start]) start++;
    const { stops, order } = active;
    const index = trackEdit(
      stops,
      order[active.at] ?? -1,
      start,
      oldEnd,
      cursor - oldEnd,
    );
    if (index < 0) return end();
    active.at = order.indexOf(index);
    active.text = now;
    queueMicrotask(() => syncMirrors(stops, now));
    draw();
  });

  return {
    insert(snippet, start, end) {
      active = null;
      const { text, stops } = expand(snippet, start);
      box.focus();
      if (!box.readOnly) {
        box.setSelectionRange(start, end);
        options.mark?.();
      }
      replace(start, end, text);
      // A read-only box, as during an edit in $EDITOR, takes no text.
      if (box.value.slice(start, start + text.length) !== text) return;
      active = { stops, order: tabOrder(stops), at: 0, text: box.value };
      go(0);
    },
    next() {
      if (current() && active) go(active.at + 1);
    },
    end,
    active: () => current() !== undefined,
    choice() {
      const stop = current();
      return stop?.choices
        ? { start: stop.start, end: stop.end, values: stop.choices }
        : null;
    },
    syncing: () => syncing,
    keydown(e) {
      const bare = !e.altKey && !e.metaKey;
      const tab = e.key === "Tab" && bare && !e.ctrlKey;
      const quit =
        bare && !e.shiftKey && (e.ctrlKey ? e.key === "g" : e.key === "Escape");
      if (e.defaultPrevented || !(tab || quit) || !current() || !active) return;
      if (tab) go(active.at + (e.shiftKey ? -1 : 1));
      else end();
      e.preventDefault();
    },
    draw,
  };
}
