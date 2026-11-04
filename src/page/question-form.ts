// The question form of the agent panel (agent-panel.ts): the choice question
// that a blocked agent waits on, read from its transcript, with one tab per
// question, the options as cards, and an "Other" field. It collects the
// answers and hands them to the panel, which sends them to the server. The
// server turns them into the keys of the agent's dialog (answer.ts), so the
// form knows no agent's keys. See BRIEF.org, "Agent actions".
//
// The form keeps its layout while Robert picks: all questions sit in one
// grid cell, and only the current one shows, so the form is as tall as the
// tallest question.
//
// Its own keys, like the palette's: 1 to 9 pick an option, and the number
// after the last option goes to the "Other" field. RET goes on through the
// panel's send, as everywhere in the panel (keyboard.ts).

import type { PendingQuestion } from "../conversation/question.ts";
import type { Answer } from "../server/answer.ts";
import { esc, fmt } from "./html.ts";

const AGENT_NAMES: Record<PendingQuestion["agent"], string> = {
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
};

export interface QuestionForm {
  node: HTMLFormElement;
  /** The call ID of the question that the form shows, or null. */
  callId(): string | null;
  /** Shows a new question. Picks start empty. */
  show(question: PendingQuestion): void;
  /** Shows no question. */
  clear(): void;
  /** Puts the focus on the current question's pick, or its first option. */
  focus(): void;
  /** Turns the Submit button off while an answer is on its way, and after. */
  setSent(sent: boolean): void;
}

export function createQuestionForm(options: {
  /** Gets the answers to all questions, once Robert submits them. */
  submit: (answers: Answer[]) => void;
  /** The "Show terminal" button. */
  showTerminal: () => void;
  /** Shows a short reply in the panel's result line. */
  say: (text: string) => void;
}): QuestionForm {
  const node = document.createElement("form");
  node.className = "question-form";
  // The panel shows it.
  node.hidden = true;
  let question: PendingQuestion | null = null;
  /** The index of the question that shows. */
  let current = 0;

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
    const other = page.querySelector<HTMLInputElement>("input.other-text");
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
  }

  function focus(): void {
    const page = pages()[current];
    const input =
      page?.querySelector<HTMLInputElement>("input.pick:checked") ??
      page?.querySelector<HTMLInputElement>("input.pick");
    input?.focus();
  }

  node.addEventListener("click", (e) => {
    const target = e.target as Element;
    const tab = target.closest<HTMLElement>(".question-tab");
    if (tab) {
      go(Number(tab.dataset.index));
      focus();
    }
    if (target.closest(".show-terminal")) options.showTerminal();
  });

  // Typing in the "Other" field picks it. Picking it goes to the field.
  node.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.matches("input.other-text") && target.value.trim()) {
      const pick = target
        .closest(".option")
        ?.querySelector<HTMLInputElement>("input.pick");
      if (pick) pick.checked = true;
    }
    markAnswered();
  });
  node.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.matches("input.pick[value=other]") && target.checked) {
      target
        .closest(".option")
        ?.querySelector<HTMLInputElement>("input.other-text")
        ?.focus();
    }
    markAnswered();
  });

  // 1 to 9 pick the option with that number. In the "Other" field they type.
  node.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || !/^[1-9]$/.test(e.key)) return;
    if ((e.target as Element).matches("input.other-text")) return;
    const picks =
      pages()[current]?.querySelectorAll<HTMLInputElement>("input.pick");
    const pick = picks?.[Number(e.key) - 1];
    if (!pick) return;
    e.preventDefault();
    // A check box toggles, as a click does.
    pick.checked = pick.type === "radio" || !pick.checked;
    pick.focus();
    pick.dispatchEvent(new Event("change", { bubbles: true }));
  });

  // RET, the panel's send, and the button: on to the next question, and on
  // the last one, submit.
  node.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!question || nextButton().disabled) return;
    if (!answerAt(current)) return options.say("Pick an answer, or type one.");
    const count = question.questions.length;
    if (current < count - 1) {
      go(current + 1);
      return focus();
    }
    const answers = question.questions.map((_, i) => answerAt(i));
    const missing = answers.indexOf(null);
    if (missing >= 0) {
      go(missing);
      focus();
      return options.say("Answer every question first.");
    }
    options.submit(answers as Answer[]);
  });

  return {
    node,
    callId: () => question?.callId ?? null,
    show(next) {
      question = next;
      current = 0;
      const { questions } = next;
      const count = questions.length;
      const title = `${AGENT_NAMES[next.agent]} asks${count > 1 ? ` · ${count} questions` : ""}`;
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
          cards.push(
            option(
              "other",
              q.options.length + 1,
              `<input class="other-text" type="text" autocomplete="off" aria-label="Other answer" placeholder="Other: type an answer" />`,
            ),
          );
        }
        return `<div class="question-page" role="group" aria-label="${esc(q.header || `Question ${i + 1}`)}"><p class="question-text">${fmt(q.question)}</p>${cards.join("")}</div>`;
      });
      node.innerHTML = `
        <div class="panel-row question-head">
          <strong>${esc(title)}</strong>
          <button type="button" class="show-terminal">Show terminal</button>
        </div>
        ${tabRow}
        <div class="question-pages">${pageHtml.join("")}</div>
        <div class="panel-row question-foot">
          <button type="submit" class="next"></button>
        </div>`;
      go(0);
    },
    clear() {
      question = null;
      node.replaceChildren();
    },
    focus,
    setSent(sent) {
      if (question) nextButton().disabled = sent;
    },
  };
}
