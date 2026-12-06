// The two blocks that ama adds to a run's conversation page (ROUTINES.org,
// "The pages"): what woke the run, on top, and its verdict, at the end. A
// run is an agent whose record names its routine and run (the record's
// routine); the store's routines hold the run (routines-text.ts, runOf).
// conversation.ts shows the blocks, and leaves them empty for any other
// agent.

import type { RoutineRun, RoutineView, Verdict } from "../view/routines.ts";
import { esc } from "./html.ts";
import {
  clock,
  dollars,
  logAddress,
  routineAddress,
  routineKey,
  runOf,
} from "./routines-text.ts";
import { store } from "./store.ts";

/** A verdict as the block at the end says it. */
const VERDICT: Record<Verdict, string> = {
  quiet: "Ended quiet: nothing worth telling",
  done: "Done",
  "needs-you": "Waits for you",
  failed: "Failed",
  unknown: "Unknown: a crash hit during an outside action",
};

/** The blocks of the run that an agent on `machine` is by its record's link, or empty texts for another agent. */
export function runBlocks(
  machine: string,
  link: { name: string; run: number } | undefined,
): { woke: string; verdict: string } {
  const found = runOf(store.routines, machine, link);
  if (!found) return { woke: "", verdict: "" };
  return {
    woke: woke(found.view, found.run),
    verdict: verdict(found.view, found.run),
  };
}

function woke(view: RoutineView, run: RoutineRun): string {
  const now = Date.now();
  const events = run.events.length
    ? `<ul>${run.events
        .map((e) => {
          const label =
            e.fate.kind === "woke" && e.fate.label
              ? ` <span class="label">${esc(e.fate.label)}</span>`
              : "";
          const extra = Object.entries(e.line)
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

function verdict(view: RoutineView, run: RoutineRun): string {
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
