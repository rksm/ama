// An MCP server's form, which Claude (onElicitation) and Codex
// (mcpServer/elicitation/request) pass on alike, as the page's questions:
// one question per field, or one that names the form's link. RUNTIME.org,
// "The harness adapters", is the spec.
//
// A form's schema is the MCP schema of elicitation/create: an object whose
// properties are flat fields of a string, a number, a boolean, or a choice
// of strings. The adapters take each harness's own answer, {action,
// content}, as reply() makes it.

import type { Field, Question } from "../conversation/question.ts";
import type { Answer } from "../server/answer.ts";
import { isObject } from "./record.ts";

/** An MCP form as the harnesses pass it on. */
export interface McpForm {
  message: string;
  /** "form", or "url" for a form that only names a link. */
  mode?: string;
  requestedSchema?: unknown;
  url?: string;
}

type FieldValue = string | number | boolean | string[];

export type FormReply =
  | { action: "accept"; content?: Record<string, FieldValue> }
  | { action: "decline" };

/** The questions of a form, and the harness's reply to their answers. */
export interface FormQuestions {
  questions: Question[];
  reply: (answers: Answer[]) => FormReply;
}

/**
 * The questions of the form, or the reason why no question can show it,
 * which the adapter declines it for.
 */
export function formQuestions(form: McpForm): FormQuestions | string {
  if (form.mode === "url") {
    // Only a web page's link opens from the page.
    const url = URL.parse(form.url ?? "");
    if (url?.protocol !== "https:" && url?.protocol !== "http:") {
      return `its link ${form.url} is no web page`;
    }
    return confirm(form.message, url.href);
  }
  if ((form.mode ?? "form") !== "form") return `its mode ${form.mode} is new`;
  const schema = form.requestedSchema;
  if (!isObject(schema) || !isObject(schema.properties)) {
    return "it names no fields";
  }
  const required = Array.isArray(schema.required) ? schema.required : [];
  const fields: { name: string; field: Field; values: string[] }[] = [];
  const questions: Question[] = [];
  for (const [name, property] of Object.entries(schema.properties)) {
    const read = fieldOf(property);
    if (!read) return `no form shows its field ${name}`;
    const { field, values, labels, multiSelect } = read;
    field.required = required.includes(name);
    fields.push({ name, field, values });
    const p = property as Record<string, unknown>;
    const title = typeof p.title === "string" ? p.title : name;
    const text = typeof p.description === "string" ? p.description : title;
    questions.push({
      id: name,
      header: title,
      // The form's message leads, on the first page.
      question: questions.length ? text : `${form.message}\n\n${text}`,
      options: labels.map((label) => ({ label, description: "", preview: "" })),
      multiSelect,
      other: labels.length === 0,
      field,
    });
  }
  // A form without fields asks only whether to go on.
  if (!questions.length) return confirm(form.message, undefined);
  return {
    questions,
    reply: (answers) => {
      const content: Record<string, FieldValue> = {};
      fields.forEach(({ name, field, values }, i) => {
        const { picks = [], text = "" } = answers[i] ?? {};
        if (!picks.length && !text.trim()) return; // optional and empty
        if (field.type === "text") content[name] = text;
        else if (field.type === "number") content[name] = Number(text);
        else if (field.type === "boolean") content[name] = picks[0] === 0;
        else if (questions[i]?.multiSelect) {
          content[name] = picks.flatMap((p) => values[p] ?? []);
        } else content[name] = values[picks[0] ?? -1] ?? "";
      });
      return { action: "accept", content };
    },
  };
}

/** One question that accepts or declines, with the form's link, if it has one. */
function confirm(message: string, url: string | undefined): FormQuestions {
  return {
    questions: [
      {
        id: "form",
        header: "Form",
        question: message,
        options: [
          {
            label: "Accept",
            description: url ? "You open the link and go on there." : "",
            preview: "",
          },
          { label: "Decline", description: "", preview: "" },
        ],
        multiSelect: false,
        other: false,
        ...(url && { url }),
      },
    ],
    // A form that names a link has no content (MCP's elicitation/create).
    reply: ([answer]) =>
      answer?.picks[0] !== 0
        ? { action: "decline" }
        : url
          ? { action: "accept" }
          : { action: "accept", content: {} },
  };
}

/**
 * A field of the schema, with the values and labels of its options, or null
 * for a property that is no flat field.
 */
function fieldOf(property: unknown): {
  field: Field;
  values: string[];
  labels: string[];
  multiSelect: boolean;
} | null {
  if (!isObject(property)) return null;
  const field = (type: Field["type"]): Field => ({ type, required: false });
  const plain = { values: [], labels: [], multiSelect: false };
  switch (property.type) {
    case "number":
    case "integer":
      return { field: field("number"), ...plain };
    case "boolean":
      return { ...plain, field: field("boolean"), labels: ["Yes", "No"] };
    case "string": {
      const choices = choicesOf(property);
      if (!choices) return { field: field("text"), ...plain };
      return { field: field("choice"), ...choices, multiSelect: false };
    }
    case "array": {
      const choices = choicesOf(property.items);
      return (
        choices && { field: field("choice"), ...choices, multiSelect: true }
      );
    }
  }
  return null;
}

/**
 * The options of a choice: an enum, maybe with enumNames, or a list of
 * {const, title} under oneOf or anyOf. Null for a property without them.
 */
function choicesOf(
  property: unknown,
): { values: string[]; labels: string[] } | null {
  if (!isObject(property)) return null;
  const texts = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((t) => typeof t === "string");
  if (texts(property.enum)) {
    const names = texts(property.enumNames) ? property.enumNames : [];
    return {
      values: property.enum,
      labels: property.enum.map((v, i) => names[i] ?? v),
    };
  }
  const list = property.oneOf ?? property.anyOf;
  if (!Array.isArray(list)) return null;
  const options = list.filter(
    (o): o is { const: string; title?: unknown } =>
      isObject(o) && typeof o.const === "string",
  );
  if (options.length !== list.length) return null;
  return {
    values: options.map((o) => o.const),
    labels: options.map((o) =>
      typeof o.title === "string" ? o.title : o.const,
    ),
  };
}
