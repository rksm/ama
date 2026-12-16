// The two blocks that ama adds to a run's conversation page (ROUTINES.org,
// "The pages"): what woke the run, on top, and its verdict, at the end, with
// "allow for this routine" while the run asks for a permission (P10). A
// run is an agent whose record names its routine and run (the record's
// routine); the store's routines hold the run (routines-text.ts, runOf).
// conversation.ts shows the blocks, and leaves them empty for any other
// agent.

import type { PendingQuestion } from "../conversation/question.ts";
import type { RequestView } from "../runner/record.ts";
import type {
  EventLine,
  RoutineRunView,
  RoutineView,
  Verdict,
} from "../view/routines.ts";
import { logAddress, routineAddress, routineKey } from "../view/routines.ts";
import { askText } from "../view/view.ts";
import { getJson } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { esc } from "./html.ts";
import { routineAction } from "./routines-actions.ts";
import { clock, dollars, runOf } from "./routines-text.ts";
import { store } from "./store.ts";

/** A verdict as the block at the end says it. */
const VERDICT: Record<Verdict, string> = {
  quiet: "Ended quiet: nothing worth telling",
  done: "Done",
  "needs-you": "Waits for you",
  failed: "Failed",
  unknown: "Unknown: a crash hit during an outside action",
};

/**
 * The blocks of the run that an agent on `machine` is by its record's link,
 * or empty texts for another agent. `question` is what the agent asks now:
 * while it asks for a permission, the verdict block offers "allow for this
 * routine" (P10), whose button names the request. `fetched` runs when the
 * line of an event that woke the run comes, to show the blocks again.
 */
export function runBlocks(
  machine: string,
  link: { name: string; run: number } | undefined,
  question: PendingQuestion | RequestView | null,
  fetched: () => void,
): { woke: string; verdict: string } {
  const found = runOf(store.routines, machine, link);
  if (!found) return { woke: "", verdict: "" };
  const command = askedCommand(question);
  return {
    woke: woke(found.view, found.run, fetched),
    verdict:
      verdict(found.view, found.run) +
      (question && command
        ? `<p class="allow">It asks: ${esc(askText(question))} <button type="button" class="seg go" data-allow="${esc(question.callId)}" data-rule="${esc(command)}" title="Yes, and write the command into may.run in ROUTINE.md, so later runs do it without asking">allow for this routine</button></p>`
        : ""),
  };
}

/**
 * The command of a permission that the machine can allow: Claude Code's
 * question about a Bash call names it after its title, and ama routine
 * allow takes it only on one line.
 */
function askedCommand(
  question: PendingQuestion | RequestView | null,
): string | null {
  if (
    !question ||
    !("kind" in question) ||
    question.kind !== "permission" ||
    question.tool !== "Bash"
  )
    return null;
  const command = (question.questions[0]?.question ?? "")
    .split("\n\n")
    .slice(1)
    .join("\n\n")
    .trim();
  return command && !command.includes("\n") ? command : null;
}

/**
 * A click in the verdict block: its "allow for this routine" shows the rule
 * that goes into may.run, and sends the allow on a yes (P10).
 */
export async function allowForRoutine(
  e: MouseEvent,
  machine: string,
  link: { name: string; run: number } | undefined,
  signal: AbortSignal,
): Promise<void> {
  const button = (e.target as Element).closest<HTMLElement>("[data-allow]");
  const request = button?.dataset.allow;
  const rule = button?.dataset.rule ?? "";
  const found = runOf(store.routines, machine, link);
  if (!request || !found) return;
  // Claude Code reads a * in a rule as any text, also a shell glob's.
  const yes = await askConfirm(
    {
      question: `Allow this command for ${found.view.name}?`,
      title: rule,
      detail: `Later runs run it without asking${rule.includes("*") ? ", and its * matches any text, such as more arguments" : ""}. "take out" on the opened routine takes it back.`,
      yes: "Allow",
    },
    signal,
  );
  if (!yes) return;
  await routineAction(
    found.view,
    "allow",
    { run: found.run.n, request },
    `Allowed it for ${found.view.name}: from its next run on, runs do it without asking`,
    signal,
  );
}

/**
 * The lines of the events that woke the runs that a page showed, by
 * machine, routine, and ID, or "reading" while one comes: a routine's view
 * leaves them out (EventRow), and an event's line never changes. A failed
 * read leaves none, so the next showing asks again.
 */
const lines = new Map<string, EventLine | "reading">();

/** The event's line, or null until it comes; then `fetched` runs. */
function lineOf(
  view: RoutineView,
  id: string,
  fetched: () => void,
): EventLine | null {
  const key = JSON.stringify([view.machine, view.name, id]);
  const line = lines.get(key);
  if (line !== undefined) return line === "reading" ? null : line;
  lines.set(key, "reading");
  const url = `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/event?id=${encodeURIComponent(id)}`;
  getJson<{ line: EventLine }>(url).then(
    (reply) => {
      lines.set(key, reply.line);
      fetched();
    },
    () => lines.delete(key),
  );
  return null;
}

function woke(
  view: RoutineView,
  run: RoutineRunView,
  fetched: () => void,
): string {
  const now = Date.now();
  const events = run.events.length
    ? `<ul>${run.events
        .map((e) => {
          const label =
            e.fate.kind === "woke" && e.fate.label
              ? ` <span class="label">${esc(e.fate.label)}</span>`
              : "";
          const extra = Object.entries(lineOf(view, e.id, fetched) ?? {})
            .filter(([k]) => !["id", "title", "drop", "urgent"].includes(k))
            .map(([k, v]) => `${esc(k)} ${esc(JSON.stringify(v))}`)
            .join(" · ");
          return `<li>${e.urgent ? `<b class="urgent">urgent</b> ` : ""}${esc(e.title)}${label}${extra ? ` <span class="dim">${extra}</span>` : ""}</li>`;
        })
        .join("")}</ul>`
    : `<p class="dim">No event: its schedule or Robert's "run now" woke it.</p>`;
  const late = run.checked - run.planned;
  return `<header><b>What woke run ${run.n}</b> of <a href="${esc(routineAddress(view))}">${esc(view.name)}</a> <span class="dim">· check planned ${esc(clock(run.planned, now))}${late > 60_000 ? `, ran ${esc(clock(run.checked, now))}` : ""} · started ${esc(clock(run.startedAt, now))}</span></header>${events}`;
}

function verdict(view: RoutineView, run: RoutineRunView): string {
  const now = Date.now();
  const v = run.verdict;
  const head = v
    ? `<b class="v-${v}">${VERDICT[v]}</b>`
    : `<b>Open</b> <span class="dim">no verdict yet</span>`;
  const facts = [
    run.endedAt ? `ended ${clock(run.endedAt, now)}` : "",
    run.dollars === null ? "" : dollars(run.dollars),
    run.resumes ? `resumed ${run.resumes} time` : "",
    run.commit ? `commit ${run.commit}` : "",
  ].filter(Boolean);
  const log = `<a href="${esc(logAddress(routineKey(view)))}">log book</a>`;
  return `<header>${head}${facts.length ? ` <span class="dim">· ${esc(facts.join(" · "))}</span>` : ""} · ${log}</header>${run.line ? `<p>${esc(run.line)}</p>` : ""}`;
}
