// Side questions on the conversation page (BRIEF.org, "Side question" in
// "Agent actions"). A side
// question goes to the agent's harness, which answers from a copy of the
// conversation and keeps nothing (POST side). The page keeps the side chat:
// one per agent, for the browser tab, in sessionStorage, and each question
// sends the earlier questions and answers along, so nothing runs between
// them. A side chat is open, with its box above the prompt box, which then
// asks follow-ups, or set aside, as one line there.
//
// The chats live at module level, as the agent panel's per-agent state does,
// so every panel of an agent in the document shows the same chat.
//
// Each question with its answer is a block, which the conversation page
// selects and copies as it does the conversation's blocks (sideExchangeOf).
//
// A side chat is a branch without an agent (BRIEF.org, "Branches"). One asked
// at a block remembers it, and keeping the chat as a branch leaves there.

import type { SideExchange } from "../shared/side.ts";
import { ICONS } from "./html.ts";
import * as markdown from "./markdown.ts";

/** A side chat. */
interface SideChat {
  exchanges: SideExchange[];
  /** Set aside: one line, and the prompt box sends prompts. */
  aside: boolean;
  /** The question on its way, or null. */
  asking: string | null;
  /** Why the last question got no answer, or null. */
  error: string | null;
  /** The agent's turn count at the last answer, or at the start. */
  turns: number;
  /** The block where the chat was asked, or null for the conversation's end. */
  at: SideAt | null;
}

/** A block of the conversation, by the byte offset of its line, and what it is, such as "reply at 10:24". */
export type SideAt = { at: number; what: string };

const chats = new Map<string, SideChat>();
/** The question and answer of each block that a box shows. */
const exchanges = new WeakMap<Element, SideExchange>();
/** The boxes of each agent, which show its chat. */
const boxes = new Map<string, Set<() => void>>();

const item = (key: string) => `ama-side:${key}`;

function chatOf(key: string): SideChat | undefined {
  if (!chats.has(key)) {
    const saved = sessionStorage.getItem(item(key));
    if (saved) chats.set(key, { ...JSON.parse(saved), asking: null });
  }
  return chats.get(key);
}

/** What hears of each change of any chat, as the log does (watchSides). */
const watchers = new Set<() => void>();

/** Saves the chat, or its end, and shows it in every box of the agent and every watcher. */
function changed(key: string): void {
  const chat = chats.get(key);
  if (chat) {
    const { exchanges, aside, error, turns, at } = chat;
    sessionStorage.setItem(
      item(key),
      JSON.stringify({ exchanges, aside, error, turns, at }),
    );
  } else sessionStorage.removeItem(item(key));
  for (const render of boxes.get(key) ?? []) render();
  for (const heard of watchers) heard();
}

/** Calls `heard` at each change of any agent's side chat, until `signal` aborts. */
export function watchSides(signal: AbortSignal, heard: () => void): void {
  watchers.add(heard);
  signal.addEventListener("abort", () => watchers.delete(heard));
}

/**
 * The questions and answers of the agent's side chat, also while it is set
 * aside, or none, and the offset of the block where it was asked, or null.
 */
export function sideChat(key: string): {
  exchanges: SideExchange[];
  at: number | null;
} {
  const chat = chatOf(key);
  return { exchanges: chat?.exchanges ?? [], at: chat?.at?.at ?? null };
}

/** Whether a question of the agent's side chat is on its way. */
export function sideAsking(key: string): boolean {
  return (chatOf(key)?.asking ?? null) !== null;
}

/** Whether the agent's side chat is open, so the prompt box asks it. */
export function sideOpen(key: string): boolean {
  const chat = chatOf(key);
  return chat !== undefined && !chat.aside;
}

/**
 * Opens the agent's side chat, a new one when it has none, or sets it aside
 * when it is open. A new one asked at a block (`at`) remembers it.
 */
export function toggleSide(
  key: string,
  turns: number,
  at: SideAt | null = null,
): void {
  const chat = chatOf(key);
  if (chat) chat.aside = !chat.aside;
  else {
    chats.set(key, {
      exchanges: [],
      aside: false,
      asking: null,
      error: null,
      turns,
      at,
    });
  }
  changed(key);
}

/** Whether the agent has a side chat, open or set aside. */
export const hasSide = (key: string): boolean => chatOf(key) !== undefined;

/** Ends the agent's side chat. */
export function closeSide(key: string): void {
  chats.delete(key);
  changed(key);
}

/**
 * Asks the question in the agent's side chat, which it opens or starts,
 * with the chat's earlier questions and answers. `post` sends POST side.
 */
export async function askSide(
  key: string,
  question: string,
  turns: number,
  post: (body: {
    question: string;
    history: SideExchange[];
  }) => Promise<{ answer: string }>,
): Promise<void> {
  if (!chatOf(key)) toggleSide(key, turns);
  const chat = chatOf(key) as SideChat;
  if (chat.asking !== null) return;
  chat.aside = false;
  chat.asking = question;
  chat.error = null;
  changed(key);
  try {
    const { answer } = await post({ question, history: chat.exchanges });
    chat.exchanges.push({ question, response: answer });
    chat.turns = turns;
  } catch (err) {
    chat.error = `${question}: ${err instanceof Error ? err.message : err}`;
  }
  chat.asking = null;
  // Unless it ended meanwhile.
  if (chats.get(key) === chat) changed(key);
}

/**
 * The side question that the box's text asks, "" for a /btw alone, which
 * opens the side chat, or null for a prompt: a text after /btw, or any text
 * while the side chat is open.
 */
export function sideQuestion(typed: string, open: boolean): string | null {
  const btw = /^\/btw(?:\s+([\s\S]*))?$/.exec(typed.trim());
  if (btw) return (btw[1] ?? "").trim();
  return open ? typed.trim() : null;
}

/**
 * The first prompt of a branch that keeps the agent's side chat, and the
 * block where the chat was asked, or null when the chat holds no answer
 * yet. The branch's conversation holds the side questions only through it.
 */
export function sideForkPrompt(
  key: string,
): { prompt: string; at: SideAt | null } | null {
  const chat = chatOf(key);
  if (!chat || chat.exchanges.length === 0) return null;
  return { prompt: forkPrompt(chat.exchanges), at: chat.at ?? null };
}

/** The question and answer of a block of a side box, if `node` is one. */
export function sideExchangeOf(node: Element): SideExchange | undefined {
  return exchanges.get(node);
}

/** The text of a question and its answer, as a copy and a quote take it. */
export function exchangeText({ question, response }: SideExchange): string {
  return `Question: ${question}\n\n${response}`;
}

/** The first prompt of a branch that keeps these side questions and answers. */
export function forkPrompt(exchanges: SideExchange[]): string {
  const asked = exchanges.map(
    (e) => `Question: ${e.question}\n\nYour answer: ${e.response}`,
  );
  return [
    "Before this branch, I asked you side questions about this conversation, which the conversation does not hold. This branch goes on from them. Here they are, with your answers:",
    ...asked,
    "Take them as part of this conversation. Say in one or two sentences where they leave us, and wait for my next prompt.",
  ].join("\n\n---\n\n");
}

export interface SideBox {
  node: HTMLElement;
  /** Shows the agent's side chat, or none. */
  show(key: string | null): void;
  /** The agent's turn count now, which says whether the conversation went on. */
  setTurns(turns: number): void;
}

/**
 * The box of the side chat, which a panel puts above its prompt box, with
 * its head's buttons. `changed` learns of each render, so the panel can
 * say in its prompt box whether it asks the side chat.
 */
export function createSideBox(options: {
  changed: () => void;
  /** Starts a branch with the side chat, as the page's F does (Keep as a branch). */
  fork?: () => void;
  /** Copies the text of all questions and answers, for the copy icon. */
  copy: (text: string) => void;
  /** The conversation's machine, for bare `ama:<id>` links. */
  machine?: () => string | undefined;
  signal?: AbortSignal;
}): SideBox {
  const node = document.createElement("section");
  node.className = "side-box";
  node.hidden = true;
  node.setAttribute("aria-label", "Side question");
  let key: string | null = null;
  let turns = 0;

  function render(): void {
    const chat = key === null ? undefined : chatOf(key);
    node.hidden = chat === undefined;
    node.classList.toggle("aside", chat?.aside === true);
    if (!chat) {
      node.replaceChildren();
      options.changed();
      return;
    }
    const went = turns - chat.turns;
    const count = chat.exchanges.length;
    const close = button(
      "side-close",
      "close",
      "✕",
      "Close the side question (C-c B)",
    );
    close.setAttribute("aria-label", "Close the side question");
    if (chat.aside) {
      const line = button(
        "side-line",
        "toggle",
        "",
        "Open the side question (C-c b)",
      );
      line.append(
        el("span", "mark", "▸"),
        el("b", "", "Side question"),
        el("span", "muted", count === 1 ? "1 asked" : `${count} asked`),
        el(
          "span",
          "last",
          chat.asking ?? chat.exchanges.at(-1)?.question ?? "",
        ),
        ...(went > 0 ? [el("span", "went", "the conversation went on")] : []),
      );
      node.replaceChildren(line, close);
      options.changed();
      return;
    }
    const title = button(
      "side-title",
      "toggle",
      "",
      "Set the side question aside (C-c b)",
    );
    title.append(
      el("b", "", "Side question"),
      " ",
      el(
        "span",
        "muted",
        chat.at
          ? `at ${chat.at.what}, not kept in the conversation`
          : "not kept in the conversation",
      ),
    );
    const keep =
      options.fork && count > 0
        ? [
            button(
              "side-fork",
              "fork",
              "Keep as a branch",
              "Start a branch with the side questions as its first prompt (C-c g z b)",
            ),
          ]
        : [];
    const copy =
      count > 0
        ? [
            button(
              "icon side-copy",
              "copy",
              "",
              "Copy the side questions and answers",
            ),
          ]
        : [];
    for (const icon of copy) {
      icon.setAttribute("aria-label", icon.title);
      icon.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.copy}</svg>`;
    }
    const parts: Node[] = [
      el("div", "side-head", "", [title, ...keep, ...copy, close]),
    ];
    chat.exchanges.forEach((exchange, i) => {
      if (i > 0) parts.push(document.createElement("hr"));
      // The Markdown sits inside the answer, so the cursor in a block's text
      // takes the question and the answer as the block's text (point.ts).
      const text = el("div", "markdown");
      text.innerHTML = markdown.reply(exchange.response, options.machine?.());
      const answer = el("div", "side-a", "", [text]);
      const block = el("div", "side-exchange", "", [
        el("div", "side-q", exchange.question),
        answer,
      ]);
      // The page's selection keys its blocks by data-key, and a quote names what it quotes by data-what.
      block.dataset.key = `side-${i}`;
      block.dataset.what = "side answer";
      exchanges.set(block, exchange);
      parts.push(block);
    });
    if (chat.asking !== null) {
      if (count > 0) parts.push(document.createElement("hr"));
      parts.push(
        el("div", "side-q", chat.asking),
        el("p", "side-note", "answering…"),
      );
    } else if (count === 0 && !chat.error) {
      parts.push(
        el(
          "p",
          "side-note",
          "Ask about the conversation. The answer stays out of it.",
        ),
      );
    } else if (went > 0 && count > 0) {
      const turnsText = went === 1 ? "1 turn" : `${went} turns`;
      parts.push(
        el(
          "p",
          "side-note side-went",
          `The conversation went on: ${turnsText} since this answer.`,
        ),
      );
    }
    if (chat.error) parts.push(el("p", "side-note error", chat.error));
    node.replaceChildren(...parts);
    options.changed();
  }

  node.addEventListener(
    "click",
    (e) => {
      const action = (e.target as Element)
        .closest("[data-side]")
        ?.getAttribute("data-side");
      if (!key || !action) return;
      if (action === "close") closeSide(key);
      else if (action === "fork") options.fork?.();
      else if (action === "copy")
        options.copy(
          (chatOf(key)?.exchanges ?? []).map(exchangeText).join("\n\n---\n\n"),
        );
      else toggleSide(key, turns);
    },
    { signal: options.signal },
  );

  options.signal?.addEventListener("abort", () => {
    if (key) boxes.get(key)?.delete(render);
  });

  return {
    node,
    show(next) {
      if (key) boxes.get(key)?.delete(render);
      key = next;
      if (key) {
        if (!boxes.has(key)) boxes.set(key, new Set());
        boxes.get(key)?.add(render);
      }
      render();
    },
    setTurns(next) {
      if (next === turns) return;
      turns = next;
      render();
    },
  };
}

/** An element with its class, its text, and its children. */
function el(
  tag: string,
  className: string,
  text = "",
  children: Node[] = [],
): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  node.append(...children);
  return node;
}

/** A button of the box, which data-side names for the box's click. */
function button(
  className: string,
  action: "toggle" | "close" | "fork" | "copy",
  text: string,
  title: string,
): HTMLButtonElement {
  const node = el("button", className, text) as HTMLButtonElement;
  node.type = "button";
  node.dataset.side = action;
  node.title = title;
  return node;
}
