import { expect, test } from "bun:test";
import {
  fromLine,
  noticeText,
  type Sender,
  waitedLine,
} from "./agent-messages.ts";
import { promptLine, readPrompt } from "./prompt.ts";
import { firedPrompt, type Wait } from "./waits.ts";

const from = (agent: string, text: string) =>
  `${fromLine({ agent, at: 0 }, 0)}\n${text}`;
const wait: Wait = {
  id: "w1abc",
  agent: "a1",
  setAt: 1_000,
  by: 2_000,
  check: null,
  every: 0,
  prompt: "Check CI of PR 12.\nThen merge.",
  fired: { at: 2_000, why: "" },
  error: null,
};
const fired = firedPrompt(wait, "its time came");

test("a prompt is Robert's unless it holds only agents' messages, a fired wait, or a notice", () => {
  expect(promptLine("Fix the build.\n\nIt fails on main.")).toEqual({
    who: "you",
    text: "Fix the build.",
  });
  expect(promptLine(from("quiet-otter-k7m2x", "Done.\nAll green."))).toEqual({
    who: "agent",
    text: "quiet-otter-k7m2x: Done.",
  });
  const two = `${waitedLine(2)}\n\n${from("a1", "One.")}\n\n${from("storm:b2", "Two.")}`;
  expect(promptLine(two)).toEqual({ who: "agents", text: "a1: One." });
  // Robert's text before the messages makes the prompt his.
  expect(promptLine(`Look at these.\n\n${two}`)).toEqual({
    who: "you",
    text: "Look at these.",
  });
  expect(readPrompt(`Look at these.\n\n${two}`)).toMatchObject({
    mine: "Look at these.",
    messages: [{ from: "a1" }, { from: "storm:b2" }],
    fired: "",
    wake: null,
    notice: false,
  });
});

test("a fired wait's line is the first line of the agent's text, and a notice is ama's", () => {
  expect(promptLine(fired)).toEqual({
    who: "wait",
    text: "Check CI of PR 12.",
  });
  // Agents' messages before a fired wait leave the prompt the wait's.
  const batch = `${from("a1", "One.")}\n\n${fired}`;
  expect(readPrompt(batch)).toMatchObject({
    who: "wait",
    mine: "",
    messages: [{ from: "a1", text: "One." }],
    fired,
    wake: { id: "w1abc", why: "its time came" },
  });
  // A wait without text names why it fired.
  const bare = firedPrompt({ ...wait, prompt: "" }, "its time came");
  expect(promptLine(bare).text).toBe("its time came");
  expect(promptLine(`Go on.\n\n${fired}`)).toEqual({
    who: "you",
    text: "Go on.",
  });
  const senders: Sender[] = [{ agent: "a1" }];
  const notice = noticeText(senders, "me");
  expect(promptLine(notice)).toMatchObject({ who: "ama" });
  expect(notice).toStartWith(promptLine(notice).text.slice(0, -1));
});

test("a long first line is cut to 160 characters", () => {
  const { text } = promptLine(`${"word ".repeat(60)}\nmore`);
  expect(text).toHaveLength(160);
  expect(text).toEndWith("…");
  expect(promptLine("x".repeat(160)).text).toBe("x".repeat(160));
});
