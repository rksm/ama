import { expect, test } from "bun:test";
import { readReply, replyPrompt } from "./reply.ts";

const input = {
  agent: {
    agent: "claude",
    pane_id: "w1:p1",
    cwd: "/tmp/demo",
    agent_status: "idle",
  },
  summary: {
    work: "Add a dark mode",
    status: "needs_you" as const,
    next: "Choose the toggle's place.",
    links: [],
    outdated: false,
  },
  text: "Agent:\nShall the toggle go in the header or the menu?",
  from: "transcript" as const,
  draft: "",
};

test("the prompt holds the summary, the messages, and a draft that is not blank", () => {
  const prompt = replyPrompt(input);
  expect(prompt).toContain(
    "The dashboard's summary:\n- Work: Add a dark mode\n- Status: needs_you\n- Next: Choose the toggle's place.\n",
  );
  expect(prompt).toContain(`-----\n${input.text}\n-----`);
  expect(prompt).not.toContain("draft");

  const later = replyPrompt({
    ...input,
    summary: { ...input.summary, outdated: true },
    draft: "the menu",
  });
  expect(later).toContain(
    "The dashboard's summary, written before the agent's latest messages:",
  );
  expect(later).toMatch(/draft in the prompt box.*:\n-----\nthe menu\n-----$/);

  const bare = replyPrompt({
    ...input,
    summary: null,
    from: "pane",
    draft: " \n",
  });
  expect(bare).not.toContain("summary");
  expect(bare).toContain("Recent terminal text of the agent's pane:");
  expect(bare).not.toContain("draft");
});

test("readReply takes the trimmed result, and throws with Claude's error", () => {
  const answer = (fields: object) =>
    JSON.stringify({ type: "result", is_error: false, ...fields });
  expect(readReply(answer({ result: " The menu.\n" }), "")).toBe("The menu.");
  expect(() =>
    readReply(answer({ is_error: true, result: "Not logged in" }), ""),
  ).toThrow("claude failed: Not logged in");
  expect(() => readReply(answer({ result: " " }), "")).toThrow(
    "claude failed: no answer",
  );
  expect(() => readReply("", "error: unknown option\n")).toThrow(
    "claude failed: error: unknown option",
  );
});
