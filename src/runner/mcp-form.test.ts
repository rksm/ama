import { expect, test } from "bun:test";
import { type FormQuestions, formQuestions } from "./mcp-form.ts";

const none = { picks: [], text: "" };

const form = (properties: object, required: string[] = []) =>
  formQuestions({
    message: "Order a cake.",
    mode: "form",
    requestedSchema: { type: "object", properties, required },
  });

test("each field of a form is a question of its type, and the message leads", () => {
  const asked = form(
    {
      name: { type: "string", title: "Name", description: "Who for?" },
      count: { type: "integer" },
      candles: { type: "boolean", title: "Candles" },
      flavor: {
        type: "string",
        enum: ["choc", "lemon"],
        enumNames: ["Chocolate"],
      },
      toppings: {
        type: "array",
        items: {
          anyOf: [{ const: "nuts", title: "Nuts" }, { const: "cream" }],
        },
      },
    },
    ["name"],
  ) as FormQuestions;
  expect(
    asked.questions.map((q) => ({
      id: q.id,
      header: q.header,
      question: q.question,
      labels: q.options.map((o) => o.label),
      multiSelect: q.multiSelect,
      other: q.other,
      field: q.field,
    })),
  ).toEqual([
    {
      id: "name",
      header: "Name",
      question: "Order a cake.\n\nWho for?",
      labels: [],
      multiSelect: false,
      other: true,
      field: { type: "text", required: true },
    },
    {
      id: "count",
      header: "count",
      question: "count",
      labels: [],
      multiSelect: false,
      other: true,
      field: { type: "number", required: false },
    },
    {
      id: "candles",
      header: "Candles",
      question: "Candles",
      labels: ["Yes", "No"],
      multiSelect: false,
      other: false,
      field: { type: "boolean", required: false },
    },
    {
      id: "flavor",
      header: "flavor",
      question: "flavor",
      labels: ["Chocolate", "lemon"],
      multiSelect: false,
      other: false,
      field: { type: "choice", required: false },
    },
    {
      id: "toppings",
      header: "toppings",
      question: "toppings",
      labels: ["Nuts", "cream"],
      multiSelect: true,
      other: false,
      field: { type: "choice", required: false },
    },
  ]);
  // An empty optional field stays out of the content.
  expect(
    asked.reply([
      { picks: [], text: "Robert" },
      { picks: [], text: "2.5" },
      { picks: [1], text: "" },
      { picks: [1], text: "" },
      none,
    ]),
  ).toEqual({
    action: "accept",
    content: { name: "Robert", count: 2.5, candles: false, flavor: "lemon" },
  });
  expect(
    asked.reply([none, none, none, none, { picks: [0, 1], text: "" }]),
  ).toEqual({ action: "accept", content: { toppings: ["nuts", "cream"] } });
});

test("a form that names a link, or no field, asks only whether to go on", () => {
  const link = formQuestions({
    message: "Sign in.",
    mode: "url",
    url: "https://example.org/login",
  }) as FormQuestions;
  expect(link.questions).toMatchObject([
    {
      question: "Sign in.",
      url: "https://example.org/login",
      options: [{ label: "Accept" }, { label: "Decline" }],
      other: false,
    },
  ]);
  expect(link.reply([{ picks: [0], text: "" }])).toEqual({ action: "accept" });
  expect(link.reply([{ picks: [1], text: "" }])).toEqual({ action: "decline" });
  const empty = form({}) as FormQuestions;
  expect(empty.questions[0]).not.toHaveProperty("url");
  expect(empty.reply([{ picks: [0], text: "" }])).toEqual({
    action: "accept",
    content: {},
  });
});

test("a form that no question can show gives the reason", () => {
  expect(formQuestions({ message: "", mode: "url", url: "file:///etc" })).toBe(
    "its link file:///etc is no web page",
  );
  expect(formQuestions({ message: "", mode: "openai/form" })).toBe(
    "its mode openai/form is new",
  );
  expect(formQuestions({ message: "", requestedSchema: null })).toBe(
    "it names no fields",
  );
  expect(form({ where: { type: "object" } })).toBe(
    "no form shows its field where",
  );
  expect(form({ tags: { type: "array", items: { type: "string" } } })).toBe(
    "no form shows its field tags",
  );
});
