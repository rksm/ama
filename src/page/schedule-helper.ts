// The schedule helper of "Start routine" and "Change routine"
// (routines-forms.ts): a panel under the schedule field that builds the
// field's text from days and times of day, or from a time between checks
// (schedule-rules.ts). The field's text stays the one truth: the panel
// writes it at each change, and reads it again when he types in the field.
// A cron line that is no "days at times" shows as its own row and stays as
// typed, and a rule without a day or a time waits in the panel and writes
// nothing yet. A time is a text field, and the rule holds what he typed:
// the browser's time field holds nothing until its last part is in, so a
// row drawn again lost a time that he had begun.

import { esc } from "./html.ts";
import {
  DAYS,
  type DayRule,
  type Plan,
  planOf,
  planText,
  type Rule,
  timeOf,
  timeText,
  UNITS,
  type Unit,
} from "./schedule-rules.ts";

/** Whether a time's text is there and is no time of day, which its field then marks. */
const badTime = (text: string) => text.trim() !== "" && timeOf(text) === null;

/** A new rule: every day, at a time that he gives. */
const freshRule = (): DayRule => ({ days: DAYS.map(() => true), times: [""] });

function ruleRow(rule: Rule, index: number, alone: boolean): string {
  const drop = alone
    ? ""
    : `<button type="button" class="sh-drop" data-drop-rule title="Take this row out">remove</button>`;
  if ("raw" in rule)
    return `<div class="sh-rule" data-rule="${index}"><code>${esc(rule.raw)}</code><span class="sh-note">is no days at times, and stays as typed.</span>${drop}</div>`;
  const days = DAYS.map(
    (day, i) =>
      `<button type="button" aria-pressed="${rule.days[i] === true}" data-day="${i}">${day.name}</button>`,
  ).join("");
  const times = rule.times
    .map(
      (time, i) =>
        `<input type="text" data-time="${i}" value="${esc(time)}" maxlength="8" spellcheck="false" autocomplete="off" aria-label="Time of day" aria-invalid="${badTime(time)}" />${rule.times.length > 1 ? `<button type="button" class="sh-x" data-drop-time="${i}" title="Take this time out" aria-label="Take ${esc(time || "this time")} out">×</button>` : ""}`,
    )
    .join("");
  return `<div class="sh-rule" data-rule="${index}"><span class="sh-days" role="group" aria-label="Days">${days}</span><span class="sh-at">at</span><span class="sh-times">${times}<button type="button" data-add-time title="Another time on these days">+ time</button></span>${drop}</div>`;
}

function panelHtml(plan: Plan): string {
  const mode = (kind: Plan["kind"], text: string) =>
    `<button type="button" role="radio" aria-checked="${plan.kind === kind}" data-mode="${kind}">${text}</button>`;
  const modes = `<div class="sh-modes" role="radiogroup" aria-label="Kind of schedule">${mode("days", "On days, at times")}${mode("every", "Every so often")}</div>`;
  if (plan.kind === "every") {
    const units = (Object.keys(UNITS) as Unit[])
      // Seconds only for a schedule that has them.
      .filter((unit) => unit !== "s" || plan.unit === "s")
      .map(
        (unit) =>
          `<option value="${unit}"${unit === plan.unit ? " selected" : ""}>${UNITS[unit]}s</option>`,
      )
      .join("");
    return `${modes}<div class="sh-rule">every <input type="number" min="1" max="999" data-n value="${plan.n}" aria-label="How many" /> <select data-unit aria-label="Unit">${units}</select></div><p class="rs-hint">Counted from the last check, not by the clock. For a time of day, pick days and times.</p>`;
  }
  return `${modes}${plan.rules.map((rule, i) => ruleRow(rule, i, plan.rules.length === 1)).join("")}<div class="sh-rule"><button type="button" data-add-rule title="Other days, with their own times">+ other days</button></div><p class="rs-hint">A time as 7, 7:30, or 18:45, in the routine's zone: tz in ROUTINE.md, else the machine's.</p>`;
}

/**
 * Makes `panel` the helper of the schedule `field`, with `toggle` as the
 * button that shows and hides it. Returns `close`, for a form that opens
 * anew, and `read`, for a change of the field's text that fires no input
 * event.
 */
export function scheduleHelper(
  panel: HTMLElement,
  field: HTMLInputElement,
  toggle: HTMLElement,
): { close(): void; read(): void } {
  let plan: Plan = { kind: "days", rules: [] };
  /** The plan of the kind that he switched away from, which a switch back restores. */
  let other: Plan | null = null;
  /** While the helper writes the field, whose input event it then leaves alone. */
  let writing = false;

  function render(focus?: string): void {
    // A time that he finished shows as the helper writes it, 7 as 07:00.
    // He types in no time field while the rows are drawn again.
    for (const rule of plan.kind === "days" ? plan.rules : [])
      if ("days" in rule)
        rule.times = rule.times.map((text) => {
          const time = timeOf(text);
          return time ? timeText(time) : text;
        });
    panel.innerHTML = panelHtml(plan);
    if (focus) panel.querySelector<HTMLElement>(focus)?.focus();
  }

  function read(): void {
    plan = planOf(field.value);
    other = null;
    // An empty schedule starts with one row to fill in.
    if (plan.kind === "days" && plan.rules.length === 0)
      plan.rules.push(freshRule());
    if (!panel.hidden) render();
  }

  function write(): void {
    field.value = planText(plan);
    writing = true;
    // The form reads the field at its input event, as when he types.
    field.dispatchEvent(new Event("input", { bubbles: true }));
    writing = false;
  }

  function show(open: boolean): void {
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) read();
  }

  toggle.addEventListener("click", () => {
    show(panel.hasAttribute("hidden"));
    if (!panel.hasAttribute("hidden"))
      panel
        .querySelector<HTMLElement>('[aria-checked="true"]')
        ?.scrollIntoView({ block: "nearest" });
  });
  field.addEventListener("input", () => {
    if (!writing) read();
  });

  const ruleOf = (el: Element): { rule: Rule | undefined; index: number } => {
    const index = Number(el.closest<HTMLElement>("[data-rule]")?.dataset.rule);
    return {
      rule: plan.kind === "days" ? plan.rules[index] : undefined,
      index,
    };
  };

  panel.addEventListener("click", (e) => {
    const button = (e.target as Element).closest<HTMLElement>("button");
    if (!button) return;
    const data = button.dataset;
    if (data.mode !== undefined) {
      if (data.mode === plan.kind) return;
      const next: Plan =
        other ??
        (data.mode === "every"
          ? { kind: "every", n: 1, unit: "h" }
          : { kind: "days", rules: [freshRule()] });
      other = plan;
      plan = next;
      write();
      render('[aria-checked="true"]');
      return;
    }
    if (plan.kind !== "days") return;
    const { rule, index } = ruleOf(button);
    const row = `[data-rule="${index}"]`;
    if (data.addRule !== undefined) {
      plan.rules.push(freshRule());
      render(`[data-rule="${plan.rules.length - 1}"] input`);
    } else if (data.dropRule !== undefined) {
      plan.rules.splice(index, 1);
      write();
      render("[data-add-rule]");
    } else if (rule && "days" in rule && data.day !== undefined) {
      // In place, so the button keeps the focus.
      const day = Number(data.day);
      rule.days[day] = !rule.days[day];
      button.setAttribute("aria-pressed", String(rule.days[day]));
      write();
    } else if (rule && "days" in rule && data.addTime !== undefined) {
      rule.times.push("");
      render(`${row} [data-time="${rule.times.length - 1}"]`);
    } else if (rule && "days" in rule && data.dropTime !== undefined) {
      rule.times.splice(Number(data.dropTime), 1);
      write();
      render(`${row} [data-add-time]`);
    }
  });

  panel.addEventListener("input", (e) => {
    const input = e.target as HTMLInputElement;
    if (plan.kind === "every") {
      const n = Number(
        panel.querySelector<HTMLInputElement>("[data-n]")?.value,
      );
      const unit = panel.querySelector<HTMLSelectElement>("[data-unit]")?.value;
      if (!(n >= 1) || !unit) return;
      plan = { kind: "every", n: Math.floor(n), unit: unit as Unit };
    } else {
      const { rule } = ruleOf(input);
      if (!rule || !("days" in rule) || input.dataset.time === undefined)
        return;
      // As typed, so a row drawn again shows it, also while it is no time yet.
      rule.times[Number(input.dataset.time)] = input.value;
      input.setAttribute("aria-invalid", String(badTime(input.value)));
    }
    write();
  });

  // The same when he leaves a time's field.
  panel.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const time = timeOf(input.value);
    const { rule } = ruleOf(input);
    if (!time || !rule || !("days" in rule) || !input.dataset.time) return;
    input.value = timeText(time);
    rule.times[Number(input.dataset.time)] = input.value;
  });

  return { close: () => show(false), read };
}
