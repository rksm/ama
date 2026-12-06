import { expect, test } from "bun:test";
import { type AskModel, NO_LABEL, triageEvent } from "./triage.ts";

const triage = {
  ask: "Does this mail carry a document worth keeping?",
  wakeOn: ["invoice", "tax"],
};
const event = {
  id: "m01",
  title: "Ihre Rechnung",
  attachments: ["Rechnung.pdf"],
};

test("the triage asks about one event and returns the model's label", async () => {
  const asked: { prompt: string; schema: object }[] = [];
  const ask: AskModel = async (prompt, schema) => {
    asked.push({ prompt, schema });
    return { label: "invoice" };
  };
  expect(await triageEvent(triage, event, ask)).toBe("invoice");
  expect(asked).toHaveLength(1);
  const [{ prompt, schema }] = asked as [{ prompt: string; schema: object }];
  expect(prompt).toContain(triage.ask);
  expect(prompt).toContain('"attachments": [');
  expect(schema).toMatchObject({
    properties: { label: { enum: ["invoice", "tax", NO_LABEL] } },
  });
});

test("an answer that is no label is a failed triage", async () => {
  for (const answer of [{ label: "Invoice" }, { label: 3 }, null, "invoice"]) {
    await expect(
      triageEvent(triage, event, async () => answer),
    ).rejects.toThrow("the triage answered no label");
  }
});

test("a failed call is a failed triage", async () => {
  const ask: AskModel = async () => {
    throw new Error("codex failed (exit 1): no login");
  };
  await expect(triageEvent(triage, event, ask)).rejects.toThrow("no login");
});
