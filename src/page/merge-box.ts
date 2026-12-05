// The merge box of the conversation page (BRANCHES.org, "Merges"): a merge
// that waits on its target's page, above the prompt box, in the row of the
// pin box and the side chat's box. It names the source and the target, and
// offers the three ways to merge in one row: a message that the source
// drafts and Robert edits, picked blocks word for word, and all the
// source's turns as history. C-c C-t steps to the next way, C-c C-c merges,
// and C-c C-k closes the box.
//
// The server says what a merge would bring (GET merge, a MergePlan), and
// drafts the message (GET merge-draft, a MergeDraft), which can take as
// long as a side question. Robert can type meanwhile: the draft then goes
// after his text.
//
// The merge that waits holds per target agent for the browser tab, in
// sessionStorage, as the side chat does, so every window of the agent shows
// the same box, also after a reload. The plan and the draft live at module
// level too, so two windows ask once.

import { errorMessage } from "../shared/errors.ts";
import {
  MERGE_WAYS,
  type MergeAnswer,
  type MergeDraft,
  type MergePlan,
  type MergeWay,
} from "../view/merge.ts";
import { agentHref } from "./agent-links.ts";
import { agentUrl, getJson, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";

/** A merge that waits in its target's box. */
export interface PendingMerge {
  /** The source agent's ID, on the target's machine, and its name. */
  source: string;
  sourceName: string;
  /** The target's name, as the box names it. */
  targetName: string;
  way: MergeWay;
  /** Close the source once the merge is done or queued. */
  closeSource: boolean;
  /** The message as Robert edits it, or null before the draft came and he typed. */
  text: string | null;
  /** The picked blocks by their `at`, or null for the default: the source's last reply. */
  picked: number[] | null;
  /** For all turns: with the tool calls and their results. */
  calls: boolean;
}

/** What the box knows from the server about a merge: the plan, the draft, and why either failed. */
interface Asked {
  plan: MergePlan | null;
  planError: string | null;
  draft: MergeDraft | null;
  draftError: string | null;
  drafting: boolean;
  /** Whether the merge's POST runs. */
  merging: boolean;
}

const merges = new Map<string, PendingMerge>();
const asked = new Map<string, Asked>();
/** The boxes of each target, which show its merge. */
const boxes = new Map<string, Set<() => void>>();
/** The targets whose boxes take the focus at their next render, after a merge started. */
const focusNext = new Set<string>();

const item = (key: string) => `ama-merge:${key}`;
/** The key of a target agent: its machine's label and its ID, as the side chat's. */
const keyOf = (machine: string, agent: string) => `${machine}/${agent}`;

function mergeOf(key: string): PendingMerge | undefined {
  if (!merges.has(key)) {
    const saved = sessionStorage.getItem(item(key));
    if (saved) merges.set(key, JSON.parse(saved));
  }
  return merges.get(key);
}

/** Saves the merge, or its end, and shows it in every box of the target. */
function changed(key: string): void {
  const merge = merges.get(key);
  if (merge) sessionStorage.setItem(item(key), JSON.stringify(merge));
  else {
    sessionStorage.removeItem(item(key));
    asked.delete(key);
  }
  for (const render of boxes.get(key) ?? []) render();
}

/**
 * Opens the merge box of the target agent on `machine` (its label), for a
 * merge from `source` by `way`, in place of a merge that waited there. The
 * box asks for the plan, and for a merge by message for the draft, and
 * takes the focus when it shows next.
 */
export function startMerge(
  machine: string,
  target: { id: string; name: string },
  source: { id: string; name: string },
  way: MergeWay,
  closeSource: boolean,
): void {
  const key = keyOf(machine, target.id);
  merges.set(key, {
    source: source.id,
    sourceName: source.name,
    targetName: target.name,
    way,
    closeSource,
    text: null,
    picked: null,
    calls: true,
  });
  asked.delete(key);
  focusNext.add(key);
  changed(key);
}

/** Asks the server for the plan, and for the draft once the way is a message, unless it asked already. */
function ask(machine: string, agent: string): void {
  const key = keyOf(machine, agent);
  const merge = mergeOf(key);
  if (!merge) return;
  let known = asked.get(key);
  const query = `?source=${encodeURIComponent(merge.source)}`;
  if (!known) {
    known = {
      plan: null,
      planError: null,
      draft: null,
      draftError: null,
      drafting: false,
      merging: false,
    };
    asked.set(key, known);
    const mine = known;
    getJson<MergePlan>(agentUrl(machine, agent, `merge${query}`))
      .then(
        (plan) => {
          mine.plan = plan;
        },
        (err) => {
          mine.planError = errorMessage(err);
        },
      )
      .finally(() => {
        if (asked.get(key) === mine) changed(key);
      });
  }
  if (merge.way !== "message" || known.drafting || known.draft) return;
  if (known.draftError) return;
  known.drafting = true;
  const mine = known;
  getJson<MergeDraft>(agentUrl(machine, agent, `merge-draft${query}`))
    .then(
      (draft) => {
        mine.draft = draft;
        const now = mergeOf(key);
        // Robert's text stays: the draft goes after it.
        if (now && asked.get(key) === mine)
          now.text = now.text?.trim()
            ? `${now.text.trimEnd()}\n\n${draft.draft}`
            : draft.draft;
      },
      (err) => {
        mine.draftError = errorMessage(err);
      },
    )
    .finally(() => {
      mine.drafting = false;
      if (asked.get(key) === mine) changed(key);
    });
}

/** The blocks that a merge by blocks brings: the picked ones, or else the source's last reply. */
export function pickedBlocks(
  merge: Pick<PendingMerge, "picked">,
  plan: Pick<MergePlan, "blocks">,
): number[] {
  if (merge.picked) return merge.picked;
  const last = plan.blocks.findLast((b) => b.kind === "reply");
  return last ? [last.at] : [];
}

/**
 * About how many tokens the merge adds to the target's context: a text's
 * length over 4, as the server's estimate of a merge of turns counts.
 */
export function mergeTokens(
  merge: Pick<PendingMerge, "way" | "text" | "picked" | "calls">,
  plan: Pick<MergePlan, "blocks" | "turns">,
): number {
  if (merge.way === "turns")
    return merge.calls ? plan.turns.tokens : plan.turns.tokensWithoutCalls;
  if (merge.way === "message") return Math.ceil((merge.text ?? "").length / 4);
  const picked = new Set(pickedBlocks(merge, plan));
  return Math.ceil(
    plan.blocks
      .filter((b) => picked.has(b.at))
      .reduce((n, b) => n + b.text.length, 0) / 4,
  );
}

/** What the box says the merge takes of the target's context. */
export function shareText(
  tokens: number,
  context: MergePlan["context"],
  target: string,
): string {
  if (!context?.window) return `about ${tokens.toLocaleString("en-US")} tokens`;
  const share = Math.max(1, Math.round((tokens / context.window) * 100));
  const now = Math.round((context.tokens / context.window) * 100);
  return `about ${share}% of ${target}'s context, which is ${now}% full`;
}

/** Why the box cannot merge now, or null. */
function mergeError(
  merge: PendingMerge,
  known: Asked | undefined,
): string | null {
  if (known?.merging) return "The merge is on its way";
  if (merge.way === "message") {
    if (merge.text?.trim()) return null;
    return known?.drafting
      ? "The draft is being written. Type the message, or wait for it."
      : "The message is empty";
  }
  if (!known?.plan) return "The merge's plan has not come yet";
  if (merge.way === "blocks" && !pickedBlocks(merge, known.plan).length)
    return "No block is picked. Tick one, or take another way.";
  if (merge.way === "turns" && !known.plan.turns.prompts)
    return `${merge.sourceName} has no turns to merge`;
  return null;
}

const WAYS: Record<MergeWay, { label: string; title: string }> = {
  message: {
    label: "a message",
    title: "The source drafts what it found, and you change it",
  },
  blocks: {
    label: "picked blocks",
    title: "The blocks that you tick, word for word",
  },
  turns: { label: "all its turns", title: "Everything it did, as history" },
};

export interface MergeBox {
  node: HTMLElement;
  /** Shows the merge that waits for the agent, or none. `machine` is the agent's machine's label. */
  show(agent: { machine: string; id: string } | null): void;
  /** Whether a merge waits in the box. */
  isOpen(): boolean;
  /** Merges, as the box shows it (C-c C-c). */
  merge(): void;
  /** Closes the box without a merge (C-c C-k). */
  cancel(): void;
  /** Steps to the next way (C-c C-t). */
  nextWay(): void;
  /** Puts the focus into the box: its message, or its first field. */
  focus(): void;
}

/**
 * The merge box of one window. `changed` learns of each render, so the
 * page can fit its dock. `notice` shows a failed merge.
 */
export function createMergeBox(options: {
  changed: () => void;
  notice: (text: string) => void;
  signal: AbortSignal;
}): MergeBox {
  const node = document.createElement("section");
  node.className = "merge-box";
  node.hidden = true;
  node.setAttribute("aria-label", "Merge");
  let agent: { machine: string; id: string } | null = null;
  const key = () => (agent ? keyOf(agent.machine, agent.id) : "");

  function set(change: (merge: PendingMerge) => void, render = true): void {
    const merge = mergeOf(key());
    if (!merge) return;
    change(merge);
    if (render) changed(key());
    else sessionStorage.setItem(item(key()), JSON.stringify(merge));
  }

  function render(): void {
    const merge = agent ? mergeOf(key()) : undefined;
    node.hidden = !merge;
    if (!merge || !agent) {
      node.replaceChildren();
      options.changed();
      return;
    }
    ask(agent.machine, agent.id);
    const known = asked.get(key());
    const plan = known?.plan ?? null;
    // The field with the focus keeps it across the render.
    const focused = node.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.part
      : undefined;

    const sourceChip = chip(
      merge.sourceName,
      `${agent.machine}:${merge.source}`,
    );
    const head = el("div", "merge-head", "", [
      el("b", "", "Merge"),
      sourceChip,
      el("span", "muted", "into"),
      el("span", "branch-chip current", merge.targetName),
    ]);
    const close = button("merge-close", "✕", "Close the merge box (C-c C-k)");
    close.setAttribute("aria-label", "Close the merge box");
    close.addEventListener("click", () => cancel());
    head.append(close);

    const ways = el("div", "merge-ways", "", [el("span", "muted", "as")]);
    ways.setAttribute("role", "radiogroup");
    ways.setAttribute("aria-label", "How the branch comes over");
    for (const way of MERGE_WAYS) {
      const pick = button("merge-way", WAYS[way].label, WAYS[way].title);
      pick.setAttribute("role", "radio");
      pick.setAttribute("aria-checked", String(merge.way === way));
      pick.dataset.part = `way-${way}`;
      pick.addEventListener("click", () => setWay(way));
      ways.append(pick);
    }
    ways.append(hint("next way", "next-merge-way", "C-c C-t"));

    const closes = merge.closeSource
      ? ` ${merge.sourceName} closes afterwards.`
      : "";
    const parts: Node[] = [head, ways];
    const note = (text: string) => el("p", "merge-note", text);
    if (merge.way === "message") {
      parts.push(
        note(
          known?.draft
            ? `${merge.sourceName} drafted this${known.draft.by === "last-reply" ? " from its last reply" : ""}. Change it as you like: this text, and nothing else, goes into the conversation as a prompt.${closes}`
            : known?.drafting
              ? `${merge.sourceName} is writing the draft. Type meanwhile: the draft goes after your text.${closes}`
              : `This text goes into the conversation as a prompt.${closes}`,
        ),
      );
      const area = document.createElement("textarea");
      area.className = "merge-text";
      area.dataset.part = "text";
      area.rows = 6;
      area.spellcheck = false;
      area.value = merge.text ?? "";
      area.placeholder = known?.drafting ? "The draft is on its way…" : "";
      area.addEventListener("input", () => {
        set((m) => {
          m.text = area.value;
        }, false);
        renderShare();
      });
      parts.push(area);
      if (known?.draftError)
        parts.push(
          el("p", "merge-note error", `No draft: ${known.draftError}`),
        );
    } else if (merge.way === "blocks") {
      parts.push(
        note(
          `Tick the blocks of ${merge.sourceName} that come over. They go into the conversation as a prompt that quotes them, word for word.${closes}`,
        ),
      );
      if (plan) {
        const picked = new Set(pickedBlocks(merge, plan));
        const list = el("div", "merge-list");
        for (const block of plan.blocks) {
          const box = document.createElement("input");
          box.type = "checkbox";
          box.checked = picked.has(block.at);
          box.dataset.part = `block-${block.at}`;
          box.addEventListener("change", () =>
            set((m) => {
              const now = new Set(pickedBlocks(m, plan));
              if (box.checked) now.add(block.at);
              else now.delete(block.at);
              m.picked = plan.blocks
                .map((b) => b.at)
                .filter((at) => now.has(at));
            }),
          );
          list.append(
            el("label", "merge-pick", "", [
              box,
              el("time", "", clockOf(block.time)),
              el(
                "span",
                "who",
                block.kind === "prompt" ? "you" : plan.source.harness,
              ),
              el("span", "text", firstLine(block.text)),
            ]),
          );
        }
        if (!plan.blocks.length)
          list.append(note(`${merge.sourceName} has no new blocks.`));
        parts.push(list);
      }
    } else {
      parts.push(
        note(
          plan?.as === "prompt"
            ? `All of ${merge.sourceName} since it left goes in as one prompt, with its turns as text: this agent's harness takes no history, or the turns do not fit its window.${closes}`
            : `All of ${merge.sourceName} since it left goes into the conversation's history as it is. The agent gets no prompt: it reads the turns with your next one.${closes}`,
        ),
      );
      if (plan) {
        const { prompts, replies, calls } = plan.turns;
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = merge.calls;
        box.dataset.part = "calls";
        box.addEventListener("change", () =>
          set((m) => {
            m.calls = box.checked;
          }),
        );
        parts.push(
          el("div", "merge-list", "", [
            el(
              "p",
              "merge-count",
              `${count(prompts, "prompt")}, ${count(replies, "reply", "replies")}`,
            ),
            ...(calls
              ? [
                  el("label", "merge-pick", "", [
                    box,
                    el(
                      "span",
                      "text",
                      `with its ${count(calls, "tool call")} and their results`,
                    ),
                  ]),
                ]
              : []),
          ]),
        );
      }
    }
    if (!plan && !known?.planError)
      parts.push(note("Asking what the merge brings…"));
    if (known?.planError)
      parts.push(el("p", "merge-note error", `No plan: ${known.planError}`));
    const ok = button("merge-ok", "Merge", "Merge (C-c C-c)");
    ok.append(" ", kbd("merge", "C-c C-c"));
    ok.addEventListener("click", () => mergeNow());
    const cancelButton = button("merge-cancel", "Cancel", "Cancel (C-c C-k)");
    cancelButton.append(" ", kbd("cancel-merge", "C-c C-k"));
    cancelButton.addEventListener("click", () => cancel());
    const share = el("span", "merge-share");
    parts.push(el("div", "merge-row", "", [ok, cancelButton, share]));
    node.replaceChildren(...parts);

    function renderShare(): void {
      const now = mergeOf(key());
      share.textContent =
        now && plan
          ? shareText(mergeTokens(now, plan), plan.context, now.targetName)
          : "";
    }
    renderShare();

    if (focusNext.delete(key())) focusBox();
    else if (focused)
      node
        .querySelector<HTMLElement>(`[data-part="${CSS.escape(focused)}"]`)
        ?.focus();
    options.changed();
  }

  function focusBox(): void {
    const field =
      node.querySelector<HTMLElement>("textarea") ??
      node.querySelector<HTMLElement>("input") ??
      node.querySelector<HTMLElement>('[aria-checked="true"]');
    field?.focus();
  }

  function setWay(way: MergeWay): void {
    set((m) => {
      m.way = way;
    });
    focusBox();
  }

  function cancel(): void {
    if (!mergeOf(key())) return;
    merges.delete(key());
    changed(key());
    echo("No merge");
  }

  async function mergeNow(): Promise<void> {
    const merge = mergeOf(key());
    const target = agent;
    if (!merge || !target) {
      echo("No merge waits here");
      return;
    }
    const k = key();
    const known = asked.get(k);
    const why = mergeError(merge, known);
    if (why) {
      echo(why);
      return;
    }
    if (known) known.merging = true;
    echo(`Merging ${merge.sourceName}…`, true);
    try {
      const answer = await postJson<MergeAnswer>(
        agentUrl(target.machine, target.id, "merge"),
        {
          source: merge.source,
          way: merge.way,
          ...(merge.way === "message" && { text: merge.text }),
          ...(merge.way === "blocks" &&
            known?.plan && { blocks: pickedBlocks(merge, known.plan) }),
          ...(merge.way === "turns" && { calls: merge.calls }),
          ...(merge.closeSource && { closeSource: true }),
          at: Date.now(),
        },
      );
      if (mergeOf(k) === merge) {
        merges.delete(k);
        changed(k);
      }
      echo(mergedText(merge, answer));
    } catch (err) {
      if (known) known.merging = false;
      echo("");
      if (!options.signal.aborted)
        options.notice(`The merge failed: ${errorMessage(err)}`);
    }
  }

  options.signal.addEventListener("abort", () => {
    if (agent) boxes.get(key())?.delete(render);
  });

  return {
    node,
    show(next) {
      if (agent) boxes.get(key())?.delete(render);
      agent = next;
      if (agent) {
        if (!boxes.has(key())) boxes.set(key(), new Set());
        boxes.get(key())?.add(render);
      }
      render();
    },
    isOpen: () => !node.hidden,
    merge: () => void mergeNow(),
    cancel,
    nextWay() {
      const merge = mergeOf(key());
      if (!merge) {
        echo("No merge waits here");
        return;
      }
      setWay(
        MERGE_WAYS[(MERGE_WAYS.indexOf(merge.way) + 1) % MERGE_WAYS.length] ??
          "message",
      );
    },
    focus: focusBox,
  };
}

/** What the echo area says after a merge. */
export function mergedText(
  merge: Pick<PendingMerge, "sourceName" | "targetName" | "way">,
  answer: Pick<MergeAnswer, "as" | "queued" | "sourceClosed">,
): string {
  const how =
    merge.way === "turns"
      ? answer.as === "history"
        ? "as history"
        : "as one prompt with its turns"
      : merge.way === "blocks"
        ? "as picked blocks"
        : "as a message";
  const when = answer.queued
    ? answer.as === "history"
      ? ", after the running turn"
      : ", queued"
    : "";
  const closed =
    answer.sourceClosed === true
      ? `, and closed ${merge.sourceName}`
      : answer.sourceClosed === false
        ? `. ${merge.sourceName} did not close`
        : "";
  return `Merged ${merge.sourceName} into ${merge.targetName} ${how}${when}${closed}`;
}

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

/** A block's time as HH:MM, or "" without one. */
function clockOf(time: string | null): string {
  const ms = time ? Date.parse(time) : Number.NaN;
  if (Number.isNaN(ms)) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** A branch's chip, which opens its page through the frame's agent links. */
export function chip(name: string, agent: string): HTMLAnchorElement {
  const link = el("a", "branch-chip", name) as HTMLAnchorElement;
  link.href = agentHref(agent);
  link.dataset.agent = agent;
  link.title = `Open ${name}`;
  return link;
}

function el(
  tag: string,
  className: string,
  text = "",
  children: (Node | string)[] = [],
): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  node.append(...children);
  return node;
}

function button(
  className: string,
  text: string,
  title: string,
): HTMLButtonElement {
  const node = el("button", className, text) as HTMLButtonElement;
  node.type = "button";
  node.title = title;
  return node;
}

/** The keys of the page's command, which the page names in it as they bind (kbd[data-key]). */
function kbd(command: string, keys: string): HTMLElement {
  const node = el("kbd", "", keys);
  node.dataset.key = command;
  return node;
}

function hint(text: string, command: string, keys: string): HTMLElement {
  return el("span", "muted merge-hint", "", [kbd(command, keys), ` ${text}`]);
}
