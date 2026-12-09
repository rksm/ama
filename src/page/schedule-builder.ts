// STUB of routine-when's segment builder (IMPLEMENT.md, "Modules, owners,
// and the seams between them", item 2): one field of the schedule's text,
// so that routine-ask's "When" step builds before routine-when's branch
// lands. The orchestrator takes routine-when's file in place of this one.

import { readSchedule, type ScheduleValue } from "./schedule-rules.ts";

export function scheduleBuilder(opts: {
  value: ScheduleValue;
  onChange(value: ScheduleValue): void;
}): { element: HTMLElement; focus(): void } {
  const element = document.createElement("div");
  element.className = "schedule-builder";
  const input = document.createElement("input");
  input.type = "text";
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("aria-label", "Schedule");
  input.value = opts.value.every ?? opts.value.cron.join("; ");
  input.addEventListener("input", () => {
    const read = readSchedule(input.value, new Date());
    if ("value" in read) opts.onChange({ ...read.value, by: opts.value.by });
  });
  element.append(input);
  return { element, focus: () => input.focus() };
}
