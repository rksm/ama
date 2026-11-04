// The choice question that a blocked agent waits on, read from the items at
// the end of its transcript. Claude Code's AskUserQuestion, Codex's
// request_user_input, and Pi's questionnaire tool ask much the same: one or
// more questions, each with options and maybe a free-text answer. See
// docs/questions.org.
//
// The call's input is untrusted transcript data. The parsers keep a question
// tool's input as JSON in the call item (entries.ts), and this module reads
// it back and checks it. A call that does not fit gives no question.
//
// The page imports this file, so it uses no Bun or DOM APIs.

import type { Item } from "./entries.ts";

/** A choice question that an agent waits on, from its transcript. */
export interface PendingQuestion {
  /** The agent whose dialog asks. Its kind decides the keys that answer it. */
  agent: "claude" | "codex" | "pi";
  /** The tool call's ID. A new question has a new one. */
  callId: string;
  /** One or more, in the dialog's order. */
  questions: Question[];
}

export interface Question {
  /** Codex's and Pi's ID; Claude's question text. */
  id: string;
  /** The short label: Claude's and Codex's header, Pi's label, or "". */
  header: string;
  question: string;
  options: { label: string; description: string; preview: string }[];
  /** Claude only: several options may be picked. */
  multiSelect: boolean;
  /** The dialog offers a free-text answer ("Other"). */
  other: boolean;
}

type Fields = Record<string, unknown>;

/** Each agent's question tool, and how one question of its input reads. */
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
 * writes its result first. `agent` is the transcript's format, such as
 * "claude", and `items` are the items at the transcript's end, in order.
 */
export function pendingQuestion(
  agent: string,
  items: Item[],
): PendingQuestion | null {
  if (!Object.hasOwn(TOOLS, agent)) return null;
  const kind = agent as PendingQuestion["agent"];
  const tool = TOOLS[kind];
  let call: Extract<Item, { kind: "call" }> | null = null;
  for (const item of items) {
    if (item.kind === "call" && item.tool === tool.name) call = item;
    else if (item.kind === "result" && item.id === call?.id) call = null;
    else if (["prompt", "reply", "divider"].includes(item.kind)) call = null;
  }
  const questions = call && questionsOf(call.input, tool.question);
  return call && questions ? { agent: kind, callId: call.id, questions } : null;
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
