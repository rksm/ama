import { expect, test } from "bun:test";
import { forkPrompt, sideQuestion } from "./side.ts";

test("/btw asks a side question, alone it opens the chat, and an open chat takes any text", () => {
  expect(sideQuestion("/btw Why the cap?", false)).toBe("Why the cap?");
  expect(sideQuestion("  /btw\nWhy\nthe cap?  ", false)).toBe("Why\nthe cap?");
  expect(sideQuestion("/btw", false)).toBe("");
  expect(sideQuestion("/btwx", false)).toBeNull();
  expect(sideQuestion("Fix it", false)).toBeNull();
  expect(sideQuestion(" Fix it ", true)).toBe("Fix it");
});

test("a fork's first prompt holds each side question and its answer, and asks the agent to wait", () => {
  const prompt = forkPrompt([
    { question: "Why the cap?", response: "Same as the watch." },
    { question: "Reset?", response: "Yes." },
  ]);
  expect(prompt).toContain(
    "Question: Why the cap?\n\nYour answer: Same as the watch.",
  );
  expect(prompt).toContain("Question: Reset?\n\nYour answer: Yes.");
  expect(prompt).toEndWith("wait for my next prompt.");
});
