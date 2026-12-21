import { expect, test } from "bun:test";
import { isNotice, readAgentMessages } from "./agent-messages.ts";

test("a quote's From line, or a prompt without one, holds no agent's message", () => {
  expect(readAgentMessages("check the relay")).toBeNull();
  const quote =
    "From [demo · porter](ama:storm:porter-k7m2x#81234.0.mif3k2l9), Edit call at 12:34:\n\n```quote\nold\n```\n\nWhy?";
  expect(readAgentMessages(quote)).toBeNull();
  // The link's text names another agent than its address.
  expect(
    readAgentMessages("From [cc-flow](ama:cc-tune), sent 11:48:\nhi"),
  ).toBeNull();
});

test("a lone message, and a notice", () => {
  expect(
    readAgentMessages("From [cc-flow](ama:cc-flow), sent 11:48:\nhi"),
  ).toEqual({
    mine: "",
    messages: [
      { from: "cc-flow", sent: "11:48", waited: 0, text: "hi", line: 1 },
    ],
  });
  expect(
    isNotice("ama: 2 messages wait in your queue, from a, b. Finish"),
  ).toBe(true);
  expect(isNotice("ama: how do I use it?")).toBe(false);
});
