// The conversation page's way into the log of its branches and between them
// (BRIEF.org, "On the conversation page"): C-x g shows the log beside the
// conversation, with its cursor on the row of the selected block; M-N and M-P
// show the next and previous branch of the family in this window; ^ goes to
// the branch point in the parent's conversation. M-n and M-p move from prompt
// to prompt on this page, so the branches take M-N and M-P.
//
// A view watches its agent's family (family.ts) only from its first use of
// these commands, since the answer reads transcripts.

import type { Entry } from "../conversation/entries.ts";
import type { FamilyJson } from "../view/branches.ts";
import { blockPart } from "./agent-links.ts";
import type { FamilyState } from "./family.ts";
import { watchFamily } from "./family.ts";
import { go, showBeside } from "./frame.ts";
import type { Run } from "./keyboard.ts";
import type { BRANCH_MOVES } from "./keys.ts";
import { buildGraph, rowAddress, tipOrder } from "./log-graph.ts";

/** The address of the log of `family`, which names its root. */
export const logAddress = (family: FamilyJson): string =>
  `/branches/${encodeURIComponent(family.machine)}/${encodeURIComponent(family.branches[0]?.id ?? family.asked)}`;

/**
 * The commands of BRANCH_MOVES for the view in `root` of the conversation
 * at `page`, of the agent `agent` on `machine`, whose selected block starts
 * with the entry that `selected` gives, until `signal` aborts.
 */
export function branchCommands(options: {
  root: HTMLElement;
  page: string;
  machine: string;
  agent: string;
  selected: () => Entry | undefined;
  echo: (text: string) => void;
  signal: AbortSignal;
}): Run<[typeof BRANCH_MOVES]> {
  const { root, page, machine, agent, selected, echo, signal } = options;
  let state: FamilyState | undefined;
  /** The command that waits for the family's first answer. */
  let waiting: ((family: FamilyJson) => void) | undefined;

  /** Runs `run` with the family, now or once its first answer came. */
  function withFamily(run: (family: FamilyJson) => void) {
    if (state?.family) return run(state.family);
    if (state?.error) return echo(`No branches: ${state.error}`);
    waiting = run;
    if (state) return;
    state = { family: null, error: null };
    echo("Reading the branches…");
    watchFamily(`${machine}:${agent}`, signal, (heard) => {
      state = heard;
      const run = waiting;
      waiting = undefined;
      if (run) echo("");
      if (heard.family) run?.(heard.family);
      else if (run) echo(`No branches: ${heard.error}`);
    });
  }

  /** M-N and M-P: the next or previous branch with an agent, in the order of their tips. */
  function step(by: 1 | -1): void {
    withFamily((family) => {
      const graph = buildGraph(family, new Map(), 2, new Set());
      const lanes = tipOrder(graph).filter((lane) => lane.agent);
      if (lanes.length < 2) return echo("This conversation has no branches");
      const at = lanes.findIndex((lane) => lane.id === agent);
      const index = (at + by + lanes.length) % lanes.length;
      const lane = lanes[index];
      if (!lane?.agent) return;
      echo(
        `${lane.name}: ${lane.agent.status} (${index + 1} of ${lanes.length})`,
      );
      go(root, lane.agent.address);
    });
  }

  return {
    "branch-log": () =>
      withFamily((family) => {
        const entry = selected();
        const part = entry && blockPart(entry);
        const hash = new URLSearchParams({ from: agent });
        if (entry) hash.set("block", `${entry.at}.${entry.n}`);
        // The log's q shows this conversation again at this block.
        hash.set("back", part ? `${page}#block=${part}` : page);
        showBeside(root, `${logAddress(family)}#${hash}`);
      }),
    "next-branch": () => step(1),
    "previous-branch": () => step(-1),
    "branch-point": () =>
      withFamily((family) => {
        const graph = buildGraph(family, new Map(), 2, new Set());
        const own = graph.lanes.find((lane) => lane.id === agent);
        const from = own?.from;
        const address = from && rowAddress(from);
        if (!own?.parent || !address)
          return echo("This conversation left no other one");
        echo(`Where "${own.name}" left "${own.parent.name}"`);
        go(root, address);
      }),
  };
}
