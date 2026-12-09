// The schedule's segment builder (ROUTINES.org, "The pages"): the When
// step of the routine's question box (routine-ask.ts) shows it on TAB. It
// builds a schedule from segments of three kinds: times of day on sets of
// days ("Mon to Fri at 07:00"), a time between checks, only between two
// times or on some days if he wants ("every 15 min from 09:00 to 17:00 on
// Mon to Fri"), and cron lines as typed, the way out for anything else.
//
// The draft (schedule-rules.ts) is the one truth: each segment shows a part
// of it, typing writes into it, and a change of its shape draws the
// segments again from it. So a half-typed "7x" stays as typed, also across
// a redraw, and the segment that does not read is marked with why under
// the segments. The keys inside: ←/→ and TAB/S-TAB move between segments,
// ↑/↓ change a value, digits type into a number, 1 to 7 toggle a day in a
// day strip, + adds a time (or a window), - drops one, and d adds a day
// set. RET, ESC, C-g, and the M- and C- keys bubble up to the box, which
// owns them. No browser time field: it has no value until its last part.

import { esc } from "./html.ts";
import {
  ALL_DAYS,
  type Clock,
  DAYS,
  daysSay,
  draftOf,
  draftValue,
  type ScheduleDraft,
  type ScheduleValue,
  type Unit,
  WEEKDAYS,
  WEEKENDS,
} from "./schedule-rules.ts";

const KINDS: [ScheduleDraft["kind"], string][] = [
  ["times", "At times"],
  ["every", "Every …"],
  ["cron", "Cron line"],
];

/** The day sets that ↑/↓ on a day strip step through. */
const DAY_SETS = [
  ALL_DAYS,
  WEEKDAYS,
  WEEKENDS,
  () => DAYS.map((_, i) => i === 0 || i === 2 || i === 4),
];

/** The units of a time between checks, in the order of ↑, and as the segment shows each. */
const UNIT_ORDER: Unit[] = ["m", "h", "d", "s"];
const UNIT_SHOWN: Record<Unit, string> = { s: "sec", m: "min", h: "h", d: "d" };

const two = (n: number) => String(n).padStart(2, "0");

const daysShown = (days: boolean[]) =>
  days.some(Boolean) ? daysSay(days) : "no day";

function stripHtml(seg: string, days: boolean[]): string {
  const items = DAYS.map(
    (day, i) =>
      `<span role="checkbox" aria-checked="${days[i] === true}" data-day="${i}" title="${day.name} (${i + 1})">${day.name.charAt(0)}</span>`,
  ).join("");
  return `<span class="sb-seg sb-days" data-seg="${seg}" tabindex="0" role="group" aria-label="Days: 1 to 7 toggle one, ↑ ↓ step through sets">${items}<span class="sb-says">${esc(daysShown(days))}</span></span>`;
}

const numberHtml = (seg: string, value: string, label: string, size = 2) =>
  `<input class="sb-seg sb-num" data-seg="${seg}" value="${esc(value)}" size="${size}" maxlength="${size}" inputmode="numeric" autocomplete="off" spellcheck="false" aria-label="${label}" />`;

const clockHtml = (seg: string, c: Clock) =>
  `<span class="sb-clock">${numberHtml(`${seg}.h`, c.h, "Hour")}:${numberHtml(`${seg}.m`, c.m, "Minute")}</span>`;

const addHtml = (seg: string, label: string) =>
  `<span class="sb-seg sb-add" data-seg="${seg}" tabindex="0" role="button">${label}</span>`;

const dropHtml = (what: string, title: string) =>
  `<span class="sb-drop" role="button" data-drop="${what}" title="${title}" aria-label="${title}">×</span>`;

function draftHtml(draft: ScheduleDraft): string {
  const kinds = KINDS.map(
    ([kind, label]) =>
      `<span role="radio" aria-checked="${draft.kind === kind}" data-kind="${kind}">${label}</span>`,
  ).join("");
  let html = `<div class="sb-row"><span class="sb-seg sb-kinds" data-seg="kind" tabindex="0" role="radiogroup" aria-label="Kind: ↑ ↓ switch">${kinds}</span></div>`;
  if (draft.kind === "times") {
    const many = draft.sets.length > 1;
    for (const [si, set] of draft.sets.entries()) {
      const times = set.times
        .map(
          (time, ti) =>
            `<span class="sb-time">${clockHtml(`t${si}.${ti}`, time)}${set.times.length > 1 ? dropHtml(`t${si}.${ti}.h`, "Drop this time (-)") : ""}</span>`,
        )
        .join("");
      html += `<div class="sb-row">${stripHtml(`days${si}`, set.days)}<span class="sb-word">at</span>${times}${addHtml(`add${si}`, "+ time")}${many ? dropHtml(`days${si}`, "Drop these days (- on them)") : ""}</div>`;
    }
    html += `<div class="sb-row">${addHtml("addset", "+ other days")}</div>`;
  } else if (draft.kind === "every") {
    const window = draft.window
      ? `<span class="sb-word">from</span>${clockHtml("from", draft.window.from)}<span class="sb-word">to</span>${clockHtml("to", draft.window.to)}${dropHtml("window", "Drop the window (-)")}`
      : addHtml("window", "+ between two times");
    html += `<div class="sb-row"><span class="sb-word">every</span>${numberHtml("n", draft.n, "How many", 4)}<span class="sb-seg sb-unit" data-seg="unit" tabindex="0" role="button" aria-label="Unit: ↑ ↓, or s m h d">${UNIT_SHOWN[draft.unit]}</span>${window}</div><div class="sb-row"><span class="sb-word">on</span>${stripHtml("days", draft.days)}</div>`;
  } else {
    html += `<div class="sb-row"><input class="sb-seg sb-cron" data-seg="cron" value="${esc(draft.text)}" autocomplete="off" spellcheck="false" aria-label="Cron lines" /></div><div class="sb-row sb-word">minute hour day month weekday, as 0 7 * * 1-5; ; between lines</div>`;
  }
  return `${html}<p class="sb-error" aria-live="polite"></p>`;
}

/**
 * A segment builder of a schedule, which starts from `value` and calls
 * `onChange` with each schedule that he builds. While a segment does not
 * read, `onChange` gets no schedule (every null, no cron lines), and the
 * builder marks the segment and says why. It keeps `value`'s deadline as
 * it is: the deadline is a question of its own.
 */
export function scheduleBuilder(opts: {
  value: ScheduleValue;
  onChange(value: ScheduleValue): void;
}): { element: HTMLElement; focus(): void } {
  const by = opts.value.by;
  let draft = draftOf(opts.value);
  /** The draft of each kind that he switched away from, which a switch back restores. */
  const kept: Partial<Record<ScheduleDraft["kind"], ScheduleDraft>> = {};
  const read = () => draftValue(draft, by);
  const builtValue = (r: ReturnType<typeof read>): ScheduleValue =>
    "value" in r ? r.value : { every: null, cron: [], by };
  /** The schedule that onChange got last; opening the builder changes nothing. */
  let sent = JSON.stringify(builtValue(read()));

  const root = document.createElement("div");
  root.className = "schedule-builder";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "Schedule");

  const segs = () => [...root.querySelectorAll<HTMLElement>("[data-seg]")];
  const segOf = (id: string) =>
    root.querySelector<HTMLElement>(`[data-seg="${id}"]`);

  function focusOn(id: string): void {
    const el = segOf(id) ?? segs()[0];
    el?.focus();
    if (el instanceof HTMLInputElement) el.select();
  }

  /** Marks the segment that does not read, says why, and passes a new schedule on. */
  function check(): void {
    const r = read();
    const at = "at" in r ? r.at : null;
    for (const el of segs()) {
      const id = el.dataset.seg ?? "";
      el.classList.toggle(
        "bad",
        at !== null && (id === at || id.startsWith(`${at}.`)),
      );
    }
    const error = root.querySelector(".sb-error");
    if (error) error.textContent = "error" in r ? r.error : "";
    const value = builtValue(r);
    const json = JSON.stringify(value);
    if (json === sent) return;
    sent = json;
    opts.onChange(value);
  }

  function render(focus?: string): void {
    root.innerHTML = draftHtml(draft);
    check();
    if (focus) focusOn(focus);
  }

  /** The clock and its part that a segment such as "t0.1.h" or "from.m" shows. */
  function clockAt(id: string): { clock: Clock; part: "h" | "m" } | null {
    const [, si, ti, end, part] =
      /^(?:t(\d+)\.(\d+)|(from|to))\.(h|m)$/.exec(id) ?? [];
    const clock =
      draft.kind === "times"
        ? draft.sets[Number(si)]?.times[Number(ti)]
        : draft.kind === "every" && end
          ? draft.window?.[end as "from" | "to"]
          : undefined;
    return clock && part ? { clock, part: part as "h" | "m" } : null;
  }

  /** The days that a day strip, such as "days0", shows. */
  function daysAt(id: string): boolean[] | null {
    const [, si] = /^days(\d*)$/.exec(id) ?? [];
    if (si === undefined) return null;
    if (draft.kind === "times") return draft.sets[Number(si)]?.days ?? null;
    return draft.kind === "every" ? draft.days : null;
  }

  /** The day set of a segment of the times kind, or the last one. */
  function setIndex(id: string): number {
    const [, si] = /^(?:t|days|add)(\d+)/.exec(id) ?? [];
    return si === undefined
      ? draft.kind === "times"
        ? draft.sets.length - 1
        : 0
      : Number(si);
  }

  function showDays(id: string): void {
    const days = daysAt(id);
    const strip = segOf(id);
    if (!days || !strip) return;
    for (const item of strip.querySelectorAll<HTMLElement>("[data-day]"))
      item.setAttribute(
        "aria-checked",
        String(days[Number(item.dataset.day)] === true),
      );
    const says = strip.querySelector(".sb-says");
    if (says) says.textContent = daysShown(days);
    check();
  }

  function toggleDay(id: string, day: number): boolean {
    const days = daysAt(id);
    if (!days || day >= days.length) return false;
    days[day] = !days[day];
    showDays(id);
    return true;
  }

  function switchKind(kind: ScheduleDraft["kind"]): void {
    if (kind === draft.kind) return;
    const r = read();
    const value = "value" in r ? r.value : null;
    kept[draft.kind] = draft;
    const days =
      draft.kind === "times"
        ? (draft.sets[0]?.days ?? WEEKDAYS())
        : draft.kind === "every"
          ? draft.days
          : WEEKDAYS();
    const made = value && draftOf(value);
    draft =
      kept[kind] ??
      (kind === "cron"
        ? { kind: "cron", text: value?.cron.join("; ") ?? "" }
        : made?.kind === kind
          ? made
          : kind === "every"
            ? {
                kind: "every",
                n: "15",
                unit: "m",
                window: null,
                days: [...days],
              }
            : {
                kind: "times",
                sets: [{ days: [...days], times: [{ h: "07", m: "00" }] }],
              });
    render("kind");
  }

  /** Moves the keys `by` segments on, stopping at the ends. */
  function move(id: string, by: number): boolean {
    const list = segs();
    const i = list.findIndex((el) => el.dataset.seg === id);
    const to = list[Math.max(0, Math.min(list.length - 1, i + by))];
    if (to?.dataset.seg) focusOn(to.dataset.seg);
    return true;
  }

  /** ↑/↓: the next value of a segment. */
  function step(id: string, by: number): boolean {
    if (id === "kind") {
      const i = KINDS.findIndex(([kind]) => kind === draft.kind);
      const [kind] = KINDS[(i + by + KINDS.length) % KINDS.length] ?? [];
      if (kind) switchKind(kind);
      return true;
    }
    const days = daysAt(id);
    if (days) {
      const i = DAY_SETS.findIndex((set) => set().join() === days.join());
      const next = DAY_SETS[(i + by + DAY_SETS.length) % DAY_SETS.length];
      if (next) days.splice(0, days.length, ...next());
      showDays(id);
      return true;
    }
    if (id === "unit" && draft.kind === "every") {
      const i = UNIT_ORDER.indexOf(draft.unit);
      setUnit(UNIT_ORDER[(i + by + UNIT_ORDER.length) % UNIT_ORDER.length]);
      return true;
    }
    const input = segOf(id);
    if (!(input instanceof HTMLInputElement)) return false;
    let text: string;
    const at = clockAt(id);
    if (at) {
      const n = Number(at.clock[at.part]);
      if (at.part === "h") {
        // A window ends at 24:00 at the latest.
        const hours = id.startsWith("to.") ? 25 : 24;
        text = two(((Number.isNaN(n) ? 8 : n) + by + hours) % hours);
      } else {
        const five = Math.round((Number.isNaN(n) ? 0 : n) / 5) * 5;
        text = two((five + by * 5 + 60) % 60);
      }
      at.clock[at.part] = text;
    } else if (id === "n" && draft.kind === "every") {
      text = String(Math.max(1, (Number(draft.n) || 0) + by));
      draft.n = text;
    } else return false;
    input.value = text;
    input.select();
    check();
    return true;
  }

  function setUnit(unit: Unit | undefined): void {
    if (draft.kind !== "every" || !unit) return;
    draft.unit = unit;
    const seg = segOf("unit");
    if (seg) seg.textContent = UNIT_SHOWN[unit];
    check();
  }

  /** A day set of its own, with the days that no set has yet. */
  function addSet(): boolean {
    if (draft.kind !== "times") return false;
    const taken = draft.sets.map((set) => set.days);
    const free = DAYS.map((_, i) => !taken.some((days) => days[i]));
    draft.sets.push({
      days: free.some(Boolean) ? free : WEEKENDS(),
      times: [{ h: "09", m: "00" }],
    });
    render(`days${draft.sets.length - 1}`);
    return true;
  }

  /** +: another time on a day set, or a window, or a day set. */
  function add(id: string): boolean {
    if (id === "addset") return addSet();
    if (draft.kind === "times") {
      const si = setIndex(id);
      const set = draft.sets[si];
      if (!set) return false;
      const last = set.times.at(-1);
      const h = Number(last?.h);
      set.times.push(
        last && /^\d{1,2}$/.test(last.h) && h < 23
          ? { h: two(h + 1), m: last.m }
          : { h: "09", m: "00" },
      );
      render(`t${si}.${set.times.length - 1}.h`);
      return true;
    }
    if (draft.kind === "every") {
      if (!draft.window)
        draft.window = { from: { h: "09", m: "00" }, to: { h: "17", m: "00" } };
      render("from.h");
      return true;
    }
    return false;
  }

  /** -: drops a time, a day set, or the window. */
  function drop(id: string): boolean {
    if (draft.kind === "times") {
      const [, si, ti] = /^t(\d+)\.(\d+)/.exec(id) ?? [];
      const set = draft.sets[Number(si ?? setIndex(id))];
      if (ti !== undefined && set && set.times.length > 1) {
        const i = Number(ti);
        set.times.splice(i, 1);
        render(`t${si}.${Math.max(0, i - 1)}.h`);
      } else if (/^days\d+$/.test(id) && draft.sets.length > 1) {
        const i = setIndex(id);
        draft.sets.splice(i, 1);
        render(`days${Math.max(0, i - 1)}`);
      }
      return true;
    }
    if (draft.kind === "every" && /^(window|from|to)/.test(id)) {
      draft.window = null;
      render("n");
      return true;
    }
    return draft.kind === "every";
  }

  /** The keys of a segment that the builder takes; the rest bubble to the box. */
  function key(id: string, e: KeyboardEvent): boolean {
    const text = id === "cron";
    const input = segOf(id) instanceof HTMLInputElement;
    switch (e.key) {
      case "Tab":
        return move(id, e.shiftKey ? -1 : 1);
      case "ArrowLeft":
      case "ArrowRight":
        return !text && move(id, e.key === "ArrowRight" ? 1 : -1);
      case "ArrowUp":
      case "ArrowDown":
        return !text && step(id, e.key === "ArrowUp" ? 1 : -1);
      case " ":
        if (input) return false;
        if (id === "kind" || id === "unit") return step(id, 1);
        return /^(add|window)/.test(id) && add(id);
    }
    if (text) return false;
    if (e.key === "+") return add(id);
    if (e.key === "-") return drop(id);
    if (e.key === "d" && draft.kind === "times") return addSet();
    if (/^[1-7]$/.test(e.key) && daysAt(id))
      return toggleDay(id, Number(e.key) - 1);
    if (e.key === ":" && id.endsWith(".h")) return move(id, 1);
    if (id === "unit" && /^[smhd]$/.test(e.key)) {
      setUnit(e.key as Unit);
      return true;
    }
    return false;
  }

  root.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const id = (e.target as Element).closest<HTMLElement>("[data-seg]")?.dataset
      .seg;
    if (id === undefined || !key(id, e)) return;
    e.preventDefault();
    e.stopPropagation();
  });

  // What he types stays as typed, and the segments stay as they are.
  root.addEventListener("input", (e) => {
    const input = e.target as HTMLInputElement;
    const id = input.dataset.seg ?? "";
    const at = clockAt(id);
    if (at) at.clock[at.part] = input.value;
    else if (id === "n" && draft.kind === "every") draft.n = input.value;
    else if (id === "cron" && draft.kind === "cron") draft.text = input.value;
    check();
  });

  root.addEventListener("focusin", (e) => {
    if (e.target instanceof HTMLInputElement && e.target.matches(".sb-num"))
      e.target.select();
  });

  root.addEventListener("click", (e) => {
    const target = e.target as Element;
    const id = target.closest<HTMLElement>("[data-seg]")?.dataset.seg ?? "";
    const kind = target.closest<HTMLElement>("[data-kind]")?.dataset.kind;
    const day = target.closest<HTMLElement>("[data-day]")?.dataset.day;
    const dropped = target.closest<HTMLElement>("[data-drop]")?.dataset.drop;
    if (kind) switchKind(kind as ScheduleDraft["kind"]);
    else if (day !== undefined) toggleDay(id, Number(day));
    else if (dropped) drop(dropped);
    else if (id === "unit") step(id, 1);
    else if (/^(add|window)/.test(id)) add(id);
  });

  render();
  return {
    element: root,
    /** The keys go to the segment that does not read, else to the first value. */
    focus() {
      const bad = root.querySelector<HTMLElement>(".sb-seg.bad");
      const first =
        draft.kind === "times"
          ? "t0.0.h"
          : draft.kind === "every"
            ? "n"
            : "cron";
      focusOn(bad?.dataset.seg ?? first);
    },
  };
}
