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
import { AnswerError, agentUrl, getJson, postJson } from "./agent-panel.ts";
import { chip } from "./branch-page.ts";
import { echo } from "./keyboard.ts";
import {
  mergedText,
  mergeTokens,
  pickedBlocks,
  shareText,
} from "./merge-plan.ts";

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
  /** Whether the draft came, so a reload asks for none again. */
  drafted?: boolean;
  /** The picked blocks by their `at`, or null for the default: the source's last reply. */
  picked: number[] | null;
  /** For all turns: with the tool calls and their results. */
  calls: boolean;
  /** The request ID and time of the last POST, kept while its body stays the same, so a retry merges once. */
  sent?: { body: string; id: string; at: number };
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
  if (asked.get(key)?.merging) {
    echo(`A merge into ${target.name} is on its way`);
    return;
  }
  const waiting = mergeOf(key);
  // A message in the box stays: the new merge changes only its way, or,
  // from another source, waits until that one is merged or cancelled.
  if (waiting?.text?.trim()) {
    if (waiting.source === source.id) {
      waiting.way = way;
      waiting.closeSource = closeSource;
    } else
      echo(
        `A merge of ${waiting.sourceName} with a message waits in ${target.name}'s box: merge or cancel it first`,
      );
    focusNext.add(key);
    changed(key);
    return;
  }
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
  if (merge.way !== "message" || merge.drafted || known.drafting) return;
  if (known.draft) return;
  if (known.draftError) return;
  known.drafting = true;
  const mine = known;
  getJson<MergeDraft>(agentUrl(machine, agent, `merge-draft${query}`))
    .then(
      (draft) => {
        mine.draft = draft;
        const now = mergeOf(key);
        // A merge on its way keeps the text that it sends: the draft waits
        // for a failure.
        if (now && asked.get(key) === mine && !mine.merging)
          takeDraft(now, draft);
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

/** Puts the draft into the message: after Robert's text, if he typed. */
function takeDraft(merge: PendingMerge, draft: MergeDraft): void {
  merge.text = merge.text?.trim()
    ? `${merge.text.trimEnd()}\n\n${draft.draft}`
    : draft.draft;
  merge.drafted = true;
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
  /** After a merge: the page gives the focus back to its prompt box. */
  merged: () => void;
  signal: AbortSignal;
}): MergeBox {
  const node = document.createElement("section");
  node.className = "merge-box";
  node.hidden = true;
  node.setAttribute("aria-label", "Merge");
  let agent: { machine: string; id: string } | null = null;
  const key = () => (agent ? keyOf(agent.machine, agent.id) : "");
  // The message's field stays across renders, so its caret and its undo
  // history stay while Robert types and the draft or the plan comes.
  const area = document.createElement("textarea");
  area.className = "merge-text";
  area.dataset.part = "text";
  area.rows = 6;
  area.spellcheck = false;
  area.addEventListener("input", () => {
    set((m) => {
      m.text = area.value;
    }, false);
    renderShare();
  });
  let renderShare = () => {};

  /** Changes the merge, and renders every box of it, or with `self` false every other box, as after typing in this one. */
  function set(change: (merge: PendingMerge) => void, self = true): void {
    const merge = mergeOf(key());
    if (!merge) return;
    change(merge);
    if (self) changed(key());
    else {
      sessionStorage.setItem(item(key()), JSON.stringify(merge));
      for (const other of boxes.get(key()) ?? []) if (other !== render) other();
    }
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
    // The field with the focus keeps it across the render, and the
    // message its caret.
    const focused = node.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.part
      : undefined;
    const caret = [area.selectionStart, area.selectionEnd] as const;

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
      if (area.value !== (merge.text ?? "")) area.value = merge.text ?? "";
      area.placeholder = known?.drafting ? "The draft is on its way…" : "";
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
    // While the merge's POST runs, the box shows what it sends.
    for (const field of node.querySelectorAll<
      HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement
    >("textarea, input, button"))
      field.disabled = !!known?.merging;

    renderShare = () => {
      const now = mergeOf(key());
      share.textContent =
        now && plan
          ? shareText(mergeTokens(now, plan), plan.context, now.targetName)
          : "";
    };
    renderShare();

    if (focusNext.delete(key())) focusBox();
    else if (focused) {
      node
        .querySelector<HTMLElement>(`[data-part="${CSS.escape(focused)}"]`)
        ?.focus();
      if (focused === "text") area.setSelectionRange(...caret);
    }
    options.changed();
  }

  function focusBox(): void {
    const field =
      node.querySelector<HTMLElement>("textarea") ??
      node.querySelector<HTMLElement>("input") ??
      node.querySelector<HTMLElement>('[aria-checked="true"]');
    field?.focus();
  }

  /** Whether the merge's POST runs, which no change may cross; says so. */
  function onItsWay(): boolean {
    if (!asked.get(key())?.merging) return false;
    echo("The merge is on its way", false, options.signal);
    return true;
  }

  function setWay(way: MergeWay): void {
    if (onItsWay()) return;
    set((m) => {
      m.way = way;
    });
    focusBox();
  }

  function cancel(): void {
    if (!mergeOf(key()) || onItsWay()) return;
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
    const body = JSON.stringify({
      source: merge.source,
      way: merge.way,
      ...(merge.way === "message" && { text: merge.text }),
      ...(merge.way === "blocks" &&
        known?.plan && { blocks: pickedBlocks(merge, known.plan) }),
      ...(merge.way === "turns" && { calls: merge.calls }),
      ...(merge.closeSource && { closeSource: true }),
    });
    // A retry of the same merge keeps its ID, as a prompt's does, so the
    // server merges it once when only its answer got lost.
    if (merge.sent?.body !== body)
      merge.sent = { body, id: crypto.randomUUID(), at: Date.now() };
    const { id, at } = merge.sent;
    if (known) known.merging = true;
    changed(k);
    const { signal } = options;
    echo(`Merging ${merge.sourceName}…`, true, signal);
    try {
      const answer = await postJson<MergeAnswer>(
        agentUrl(target.machine, target.id, "merge"),
        { ...JSON.parse(body), id, at },
      );
      if (mergeOf(k) === merge) {
        merges.delete(k);
        changed(k);
      }
      echo(mergedText(merge, answer), false, signal);
      if (!signal.aborted) options.merged();
    } catch (err) {
      if (known) known.merging = false;
      // A definite refusal is no lost answer: a retry is a new request.
      if (err instanceof AnswerError && err.status < 500)
        merge.sent = undefined;
      if (known?.draft && !merge.drafted) takeDraft(merge, known.draft);
      changed(k);
      echo("", false, signal);
      if (!signal.aborted) {
        options.notice(`The merge failed: ${errorMessage(err)}`);
        focusBox();
      }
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
