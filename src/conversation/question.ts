// The choice question that a blocked agent waits on, read from the items at
// the end of its transcript. Claude Code's AskUserQuestion, Codex's
// request_user_input and request_user_input_async, and Pi's questionnaire
// tool ask much the same: one or more questions, each with options and maybe
// a free-text answer. See docs/questions.org.
//
// The call's input is untrusted transcript data. The parsers keep a question
// tool's input as JSON in the call item (entries.ts), and this module reads
// it back and checks it. A call that does not fit gives no question.
//
// The page imports this file, so it uses no Bun or DOM APIs.

import type { Item } from "./entries.ts";

/** A question that an agent waits on. */
/**
 * The answer to one question: the indexes of the picked options, from 0,
 * and the free text of "Other", or "". A single-select question takes one
 * of the two, a multi-select question any of its options and the text.
 */
export interface Answer {
  picks: number[];
  text: string;
}

export interface PendingQuestion {
  /** The agent whose dialog asks. */
  agent: "claude" | "codex" | "pi";
  /**
   * The question tool, such as AskUserQuestion, or "dialog" for a dialog
   * on the screen, such as a permission prompt. It decides the keys that
   * answer the dialog: Codex has two tools with different dialogs.
   */
  tool: string;
  /** The tool call's ID, the first one's for Codex's async questions. A new question has a new one. */
  callId: string;
  /** One or more, in the dialog's order. */
  questions: Question[];
}

export interface Question {
  /** Codex's and Pi's ID; the question text of Claude and of Codex's async questions. */
  id: string;
  /** The short label: Claude's and Codex's header, Pi's label, or "". */
  header: string;
  question: string;
  options: { label: string; description: string; preview: string }[];
  /** Claude only: several options may be picked. */
  multiSelect: boolean;
  /** The dialog offers a free-text answer ("Other"). */
  other: boolean;
  /** Codex only: the free-text answer is a secret, which the form hides. */
  secret?: boolean;
  /** A field of an MCP form, which an answer may leave empty when it is optional. */
  field?: Field;
  /** A link that the question asks Robert to open, as an MCP form names one. */
  url?: string;
}

/**
 * A field's type. A text or a number is the free-text answer, a yes or no
 * and a choice are options.
 */
export interface Field {
  type: "text" | "number" | "boolean" | "choice";
  required: boolean;
}

/** Why an answer does not fit a field, or null when it fits. */
export function fieldError(
  field: Field,
  answer: { picks: number[]; text: string },
): string | null {
  if (answer.picks.length === 0 && answer.text.trim() === "") {
    return field.required ? "This field needs an answer." : null;
  }
  if (field.type === "number" && !Number.isFinite(Number(answer.text))) {
    return "Type a number.";
  }
  return null;
}

type Fields = Record<string, unknown>;

/**
 * Each agent's question tool that waits for the answer, and how one
 * question of its input reads. Codex's async questions follow below.
 */
const TOOLS: Record<
  PendingQuestion["agent"],
  { name: string; question: (q: Fields) => Question | null }
> = {
  claude: {
    name: "AskUserQuestion",
    question: (q) => {
      const options = optionsOf(q.options);
      if (!isText(q.question) || !isText(q.header) || !options) return null;
      if (!isFlag(q.multiSelect)) return null;
      const multiSelect = q.multiSelect === true;
      return {
        id: q.question,
        header: q.header,
        question: q.question,
        options,
        multiSelect,
        other: !claudePreviews({ multiSelect, options }),
      };
    },
  },
  codex: {
    name: "request_user_input",
    question: (q) => {
      const options = optionsOf(q.options);
      if (!isText(q.id) || !isText(q.header) || !isText(q.question)) {
        return null;
      }
      if (!options) return null;
      // Codex always adds "Other".
      return {
        id: q.id,
        header: q.header,
        question: q.question,
        options,
        multiSelect: false,
        other: true,
      };
    },
  },
  pi: {
    name: "questionnaire",
    question: (q) => {
      const options = optionsOf(q.options);
      const header = q.label ?? "";
      if (!isText(q.id) || !isText(q.prompt) || !isText(header)) return null;
      if (!options || !isFlag(q.allowOther)) return null;
      return {
        id: q.id,
        header,
        question: q.prompt,
        options,
        multiSelect: false,
        other: q.allowOther !== false,
      };
    },
  },
};

/**
 * Whether the question's dialog offers "Chat about this", which ends the
 * question without an answer and tells the agent to talk it over first.
 * Only Claude Code's AskUserQuestion has it.
 */
export function offersChat(question: Pick<PendingQuestion, "tool">): boolean {
  return question.tool === TOOLS.claude.name;
}

/**
 * Whether Claude Code shows a question in its preview layout: the options
 * beside the preview of the one under the cursor, and no "Other" row. A
 * single-select question with any preview gets it. A preview of only
 * spaces counts as none.
 */
export function claudePreviews(
  q: Pick<Question, "multiSelect" | "options">,
): boolean {
  return !q.multiSelect && q.options.some((o) => o.preview.trim() !== "");
}

/**
 * The question that the agent waits on: the newest call of its question
 * tool without its result. A prompt, a reply, or a divider after the call
 * means that the question was dropped. Other calls and their results may
 * follow it: Claude runs a call that it made next to the question, and
 * writes its result first. Without such a call, a Codex agent may wait on
 * its async questions. `agent` is the transcript's format, such as
 * "claude", and `items` are the items at the transcript's end, in order.
 */
export function pendingQuestion(
  agent: string,
  items: Item[],
): PendingQuestion | null {
  if (!Object.hasOwn(TOOLS, agent)) return null;
  const kind = agent as PendingQuestion["agent"];
  const tool = TOOLS[kind];
  let call: Call | null = null;
  for (const item of items) {
    if (item.kind === "call" && item.tool === tool.name) call = item;
    else if (item.kind === "result" && item.id === call?.id) call = null;
    else if (["prompt", "reply", "divider"].includes(item.kind)) call = null;
  }
  // Codex's dialog of a waiting question takes the keys before its list of
  // async questions does.
  if (!call) return kind === "codex" ? asyncQuestions(items) : null;
  const questions = questionsOf(call.input, tool.question);
  return questions
    ? { agent: kind, tool: tool.name, callId: call.id, questions }
    : null;
}

type Call = Extract<Item, { kind: "call" }>;

/**
 * The questions of Codex's request_user_input_async calls that wait for an
 * answer, in the order that Codex lists them. The agent goes on working
 * after it asks, and Codex keeps each question under its prompt box until
 * an answer (its result, see codex.ts) or the turn's end. A final reply or
 * a divider ends the turn. A prompt starts a new turn, or steers this one,
 * which keeps the questions. The two look alike, so a prompt drops them
 * all: a form that misses a question is better than one whose keys answer
 * another one. For the same reason, a question that does not fit drops the
 * others.
 */
function asyncQuestions(items: Item[]): PendingQuestion | null {
  let calls: Call[] = [];
  for (const item of items) {
    if (item.kind === "call" && item.tool === ASYNC_TOOL) calls.push(item);
    else if (item.kind === "result") {
      calls = calls.filter((call) => call.id !== item.id);
    } else if (
      item.kind === "prompt" ||
      item.kind === "divider" ||
      (item.kind === "reply" && item.final)
    ) {
      calls = [];
    }
  }
  const questions: Question[] = [];
  for (const call of calls) {
    // codex.ts makes one call per question.
    const [question] = questionsOf(call.input, asyncQuestion) ?? [];
    if (!question) return null;
    questions.push(question);
  }
  const [first] = calls;
  return first
    ? { agent: "codex", tool: ASYNC_TOOL, callId: first.id, questions }
    : null;
}

const ASYNC_TOOL = "request_user_input_async";

/**
 * One question of Codex's request_user_input_async: a title and maybe
 * options as plain text. Codex always offers a free-text answer. It drops
 * an option above 512 bytes from its list, which would shift the numbers,
 * so such a question gives no form.
 * lessismore: the keys pick by digit, so a question with more than 9
 * options gives no form. Revisit when Codex asks with more options; in
 * Robert's 90 calls until 2026-11-06, it used at most 3.
 */
function asyncQuestion(q: Fields): Question | null {
  const options = q.options ?? [];
  if (!isText(q.title) || !Array.isArray(options) || options.length > 9) {
    return null;
  }
  const bytes = new TextEncoder();
  const fits = (o: unknown): o is string =>
    isText(o) && bytes.encode(o).length <= 512;
  if (!options.every(fits)) return null;
  return {
    id: q.title,
    header: "",
    question: q.title,
    options: options.map((label) => ({ label, description: "", preview: "" })),
    multiSelect: false,
    other: true,
  };
}

/** The questions of a call's JSON input, or null when one does not fit. */
function questionsOf(
  input: string,
  question: (q: Fields) => Question | null,
): Question[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isFields(parsed) || !Array.isArray(parsed.questions)) return null;
  const questions: Question[] = [];
  for (const q of parsed.questions) {
    const read = isFields(q) ? question(q) : null;
    if (!read) return null;
    questions.push(read);
  }
  return questions.length ? questions : null;
}

/** The options, each with a label and maybe a description and a preview. */
function optionsOf(value: unknown): Question["options"] | null {
  if (!Array.isArray(value)) return null;
  const options: Question["options"] = [];
  for (const option of value) {
    if (!isFields(option)) return null;
    const { label, description = "", preview = "" } = option;
    if (!isText(label) || !isText(description) || !isText(preview)) {
      return null;
    }
    options.push({ label, description, preview });
  }
  return options;
}

const isFields = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
/** An optional flag: absent, true, or false. */
const isFlag = (v: unknown) => v === undefined || typeof v === "boolean";
