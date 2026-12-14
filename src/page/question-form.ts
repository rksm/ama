// The question form of the agent panel (agent-panel.ts): the request that a
// blocked agent waits on, with one tab per question, the options as cards,
// and an "Other" field. It collects the answers and hands them to the panel,
// which sends them to the agent's runner. See BRIEF.org, "Agent actions".
//
// The form keeps its layout while Robert picks: all questions sit in one
// grid cell, and only the current one shows, so the form is as tall as the
// tallest question. The "Other" field is a textarea whose text wraps and
// whose height grows with it (style.css), so a long answer stays in view; a
// secret's field stays a password input.
//
// Its own keys, like the palette's: 1 to 9 pick an option, and the number
// after the last option goes to the "Other" field. Up and Down move between
// the options, with the "Other" field as the last row, and Left and Right
// between the questions. RET goes on through the page's answer-question,
// which config.yaml can bind apart from the panel's send (keys.ts,
// QUESTION). Every move between questions takes the focus along, so the
// keys stay in the form.
//
// A single-select question starts with its first option picked, the one
// that the agent recommends most often, so RET after RET takes them.
//
// On the conversation page, the current question is a block of the page's
// text too, with the key "question", so the page's cursor reads and selects
// in it (point.ts). The rows keep their keys, and RET in the text comes back
// to the row of the option under the cursor (focus).
//
// Claude's questions get a "Chat about this" button too, as Claude's dialog
// has, which hands the question back to the agent without an answer.
//
// A runner's agent asks through its record (BRIEF.org, "The harness
// adapters"): a choice question, a permission whose options are the
// harness's decisions, or a plan approval with the plan as Markdown. Its
// free text is the reason of a deny, or what a plan should change. A request
// that ends by itself, as Pi's dialogs can, shows the time that is left.
//
// An MCP server's form comes as one question per field (mcp-form.ts in
// src/runner/): a text or a number to type, or options for a yes or no and
// a choice. Such a question starts without a pick, and an optional one may
// stay empty. A form that names a link shows it. To decline a form, Robert
// stops the turn.

import {
  type Answer,
  fieldError,
  offersChat,
  type PendingQuestion,
} from "../conversation/question.ts";
import type { RequestView } from "../runner/record.ts";
import { esc, fmt } from "./html.ts";
import * as markdown from "./markdown.ts";
import { type Field, fieldsOf, fillFields } from "./reload.ts";

type Asked = PendingQuestion | RequestView;

/** The "Other" field: a textarea, or a password input for a secret. */
type OtherField = HTMLTextAreaElement | HTMLInputElement;

const AGENT_NAMES: Record<Asked["agent"], string> = {
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  fake: "The fake harness",
};

/** The free-text field of a request whose text answers no, by its kind. */
const REASON: Partial<Record<RequestView["kind"], [string, string]>> = {
  permission: ["Reason", "Deny, and type why"],
  plan: ["Changes", "Keep planning: type what to change"],
};

/** The answer to a field that stays empty. */
const NONE: Answer = { picks: [], text: "" };

export interface QuestionForm {
  node: HTMLFormElement;
  /** The call ID of the question that the form shows, or null. */
  callId(): string | null;
  /** Shows a new question. Only single-select questions start with a pick. */
  show(question: Asked): void;
  /** Shows no question. */
  clear(): void;
  /**
   * Puts the focus on the current question's pick, or its first row. With
   * `at` in an option's text, it goes to that option's row instead, and
   * picks it in a single-select question, as Up and Down do.
   */
  focus(at?: Node | null): void;
  /** Turns the Submit button off while an answer is on its way, and after. */
  setSent(sent: boolean): void;
  /** The answers that the form holds, as its fields. */
  fields(): Field[];
  /** Puts in the fields of another form of the same question, without changed(). */
  fill(fields: Field[]): void;
}

export function createQuestionForm(options: {
  /** Gets the answers to all questions, once Robert submits them. */
  submit: (answers: Answer[]) => void;
  /** Picks the dialog's "Chat about this" (offersChat). */
  chat: () => void;
  /** Shows a short reply in the panel's result line. */
  say: (text: string) => void;
  /** Learns of each answer that Robert picks or types. */
  changed: () => void;
  /** Learns of each change of the question that shows, whose page is a block of the conversation page. */
  shown?: () => void;
  /** The conversation's machine, for bare `ama:<id>` links in plan text. */
  machine?: () => string | undefined;
}): QuestionForm {
  const node = document.createElement("form");
  node.className = "question-form";
  // The panel shows it.
  node.hidden = true;
  let question: Asked | null = null;
  /** The index of the question that shows. */
  let current = 0;
  /** Counts down the time that a request has left. */
  let countdown: ReturnType<typeof setInterval> | undefined;
  /**
   * While fill() puts in answers: the form moves no focus, picks nothing
   * for the text of "Other", since the answers hold the picks, and tells of
   * no change.
   */
  let filling = false;

  const pages = () => [...node.querySelectorAll<HTMLElement>(".question-page")];
  const tabs = () => [...node.querySelectorAll<HTMLElement>(".question-tab")];
  const nextButton = () =>
    node.querySelector("button.next") as HTMLButtonElement;

  /** The answer that the form holds for a question, or null while it has none. */
  function answerAt(index: number): Answer | null {
    const page = pages()[index];
    if (!page) return null;
    const picked = [
      ...page.querySelectorAll<HTMLInputElement>("input.pick:checked"),
    ];
    const picks = picked
      .filter((input) => input.value !== "other")
      .map((input) => Number(input.value));
    const other = page.querySelector<OtherField>(".other-text");
    const text = picked.some((input) => input.value === "other")
      ? (other?.value.trim() ?? "")
      : "";
    return picks.length || text ? { picks, text } : null;
  }

  function markAnswered(): void {
    tabs().forEach((tab, i) => {
      tab.classList.toggle("answered", answerAt(i) !== null);
    });
  }

  /** Shows question `index`. */
  function go(index: number): void {
    current = index;
    pages().forEach((page, i) => {
      page.classList.toggle("current", i === index);
    });
    tabs().forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === index));
    });
    const last = index === (question?.questions.length ?? 0) - 1;
    nextButton().textContent = last ? "Submit" : "Next question";
    options.shown?.();
  }

  function focus(at?: Node | null): void {
    const all = rows();
    const element = at instanceof Element ? at : at?.parentElement;
    const under = element?.closest(".option");
    const row = all.find((row) => row.closest(".option") === under);
    if (row) {
      focusRow(row);
      return;
    }
    const picked = pages()
      [current]?.querySelector("input.pick:checked")
      ?.closest(".option");
    (all.find((row) => row.closest(".option") === picked) ?? all[0])?.focus();
  }

  /** Shows question `index` and puts the focus in it. */
  function goTo(index: number): void {
    go(index);
    focus();
  }

  /**
   * The current question's rows, as the elements that take the focus: each
   * option's pick, and the "Other" field.
   */
  function rows(): HTMLElement[] {
    const options = pages()[current]?.querySelectorAll(".option") ?? [];
    return [...options].flatMap(
      (option) =>
        option.querySelector<HTMLElement>(".other-text") ??
        option.querySelector<HTMLElement>("input.pick") ??
        [],
    );
  }

  /**
   * Up and Down: the focus moves one row, and stops at the ends. In a
   * single-select question it picks the row too, as radio buttons do, so
   * RET never takes another option than the one with the focus.
   */
  function moveRow(step: number): void {
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const row = all[Math.min(Math.max(at + step, 0), all.length - 1)];
    if (row) focusRow(row);
  }

  /** Puts the focus on a row, and in a single-select question picks it. */
  function focusRow(row: HTMLElement): void {
    row.focus();
    const pick = row
      .closest(".option")
      ?.querySelector<HTMLInputElement>("input.pick");
    if (pick?.type === "radio") {
      pick.checked = true;
      markAnswered();
      options.changed();
    }
  }

  node.addEventListener("click", (e) => {
    const target = e.target as Element;
    const tab = target.closest<HTMLElement>(".question-tab");
    if (tab) goTo(Number(tab.dataset.index));
    if (target.closest("button.chat")) options.chat();
  });

  // Typing in the "Other" field picks it. Picking it goes to the field.
  node.addEventListener("input", (e) => {
    const target = e.target as OtherField;
    if (!filling && target.matches(".other-text") && target.value.trim()) {
      const pick = target
        .closest(".option")
        ?.querySelector<HTMLInputElement>("input.pick");
      if (pick) pick.checked = true;
    }
    markAnswered();
    if (!filling) options.changed();
  });
  node.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement;
    if (
      !filling &&
      target.matches("input.pick[value=other]") &&
      target.checked
    ) {
      target
        .closest(".option")
        ?.querySelector<OtherField>(".other-text")
        ?.focus();
    }
    markAnswered();
    if (!filling) options.changed();
  });

  // The form's own keys. In the "Other" field, digits and Left and Right
  // keep their meaning for the text. The form takes the arrows from radio
  // buttons too, which would move on their own.
  node.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const inText = (e.target as Element).matches(".other-text");
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      moveRow(e.key === "ArrowDown" ? 1 : -1);
    } else if (!inText && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      const next = current + (e.key === "ArrowRight" ? 1 : -1);
      if (question && next >= 0 && next < question.questions.length) {
        goTo(next);
      }
    } else if (!inText && /^[1-9]$/.test(e.key)) {
      const picks =
        pages()[current]?.querySelectorAll<HTMLInputElement>("input.pick");
      const pick = picks?.[Number(e.key) - 1];
      if (!pick) return;
      // A check box toggles, as a click does.
      pick.checked = pick.type === "radio" || !pick.checked;
      pick.focus();
      pick.dispatchEvent(new Event("change", { bubbles: true }));
    } else return;
    e.preventDefault();
  });

  /** Why the answer to question `index` cannot go yet, or null. */
  function problem(index: number): string | null {
    const field = question?.questions[index]?.field;
    const answer = answerAt(index);
    if (field) return fieldError(field, answer ?? NONE);
    return answer ? null : "Pick an answer, or type one.";
  }

  // answer-question, the panel's send, and the button: on to the next
  // question, and on the last one, submit.
  node.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!question || nextButton().disabled) return;
    const now = problem(current);
    if (now) return options.say(now);
    const count = question.questions.length;
    if (current < count - 1) return goTo(current + 1);
    const missing = question.questions.findIndex((_, i) => problem(i));
    if (missing >= 0) {
      goTo(missing);
      return options.say("Answer every question first.");
    }
    options.submit(question.questions.map((_, i) => answerAt(i) ?? NONE));
  });

  return {
    node,
    callId: () => question?.callId ?? null,
    show(next) {
      question = next;
      current = 0;
      const { questions } = next;
      const count = questions.length;
      const kind = "kind" in next ? next.kind : null;
      const asks =
        kind === "permission"
          ? "asks for permission"
          : kind === "plan"
            ? "asks to approve its plan"
            : questions.some((q) => q.field || q.url)
              ? `passes on a form of the MCP server ${next.tool}`
              : "asks";
      const title = `${AGENT_NAMES[next.agent] ?? next.agent} ${asks}${count > 1 ? ` · ${count} questions` : ""}`;
      // One tab per question, only when there are several.
      const tabRow =
        count > 1
          ? `<div class="question-tabs" role="tablist">${questions
              .map(
                (q, i) =>
                  `<button type="button" role="tab" class="question-tab" data-index="${i}">${esc(q.header || `Q${i + 1}`)}</button>`,
              )
              .join("")}</div>`
          : "";
      const pageHtml = questions.map((q, i) => {
        const type = q.multiSelect ? "checkbox" : "radio";
        const name = `${next.callId}-${i}`;
        const option = (value: string, number: number, body: string) =>
          `<label class="option"><input class="pick" type="${type}" name="${esc(name)}" value="${value}" /><span class="option-body">${body}</span><kbd class="option-key">${number}</kbd></label>`;
        const cards = q.options.map((o, j) =>
          option(
            String(j),
            j + 1,
            `<span class="option-label">${fmt(o.label)}</span>${o.description ? `<span class="option-description">${fmt(o.description)}</span>` : ""}${o.preview ? `<pre class="option-preview">${esc(o.preview)}</pre>` : ""}`,
          ),
        );
        if (q.other) {
          // Codex asks many async questions without options.
          const [label, hint] =
            (kind && REASON[kind]) ??
            (q.field?.type === "number"
              ? ["Number", "Type a number"]
              : q.options.length
                ? ["Other answer", "Other: type an answer"]
                : ["Answer", "Type an answer"]);
          const mode = q.field?.type === "number" ? ' inputmode="decimal"' : "";
          const attributes = `class="other-text"${mode} autocomplete="off" aria-label="${label}" placeholder="${hint}"`;
          cards.push(
            option(
              "other",
              q.options.length + 1,
              q.secret
                ? `<input type="password" ${attributes} />`
                : `<textarea rows="1" ${attributes}></textarea>`,
            ),
          );
        }
        // A plan is long Markdown, which scrolls in a box of its own.
        const optional = q.field && !q.field.required ? " (optional)" : "";
        const text =
          kind === "plan"
            ? `<div class="question-plan markdown">${markdown.reply(q.question, options.machine?.())}</div>`
            : `<p class="question-text">${fmt(q.question)}${optional}</p>`;
        // The link opens in a tab of its own, away from the dashboard.
        const link = q.url
          ? `<p class="question-link"><a href="${esc(q.url)}" target="_blank" rel="noopener noreferrer">${esc(q.url)}</a></p>`
          : "";
        return `<div class="question-page" data-key="question" role="group" aria-label="${esc(q.header || `Question ${i + 1}`)}">${text}${link}${cards.join("")}</div>`;
      });
      node.innerHTML = `
        <div class="panel-row question-head">
          <strong>${esc(title)}</strong>
          <span class="question-ends muted"></span>
        </div>
        ${tabRow}
        <div class="question-pages">${pageHtml.join("")}</div>
        <div class="panel-row question-foot">
          ${offersChat(next) ? `<button type="button" class="chat">Chat about this</button>` : ""}
          <button type="submit" class="next"></button>
        </div>`;
      pages().forEach((page, i) => {
        if (questions[i]?.field) return;
        const first = page.querySelector<HTMLInputElement>(
          'input.pick[type=radio][value="0"]',
        );
        if (first) first.checked = true;
      });
      markAnswered();
      go(0);
      clearInterval(countdown);
      const endsAt = "endsAt" in next ? next.endsAt : null;
      if (endsAt !== null) {
        const ends = node.querySelector(".question-ends") as HTMLElement;
        const tick = () => {
          const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
          ends.textContent = left
            ? `ends in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`
            : "the time is up";
          if (!left) clearInterval(countdown);
        };
        tick();
        countdown = setInterval(tick, 1000);
      }
    },
    clear() {
      question = null;
      clearInterval(countdown);
      node.replaceChildren();
      options.shown?.();
    },
    focus,
    setSent(sent) {
      for (const button of node.querySelectorAll<HTMLButtonElement>(
        "button.next, button.chat",
      ))
        button.disabled = sent;
    },
    fields: () => fieldsOf(node),
    fill(fields) {
      filling = true;
      try {
        fillFields(node, fields);
      } finally {
        filling = false;
      }
    },
  };
}
