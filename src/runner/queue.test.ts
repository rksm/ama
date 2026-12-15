import { expect, test } from "bun:test";
import { batchText } from "./queue.ts";
import type { QueuedPrompt } from "./record.ts";

const at = new Date(2026, 11, 15, 11, 48).getTime();
const prompt = (text: string, agent?: string): QueuedPrompt => ({
  id: text,
  text,
  images: [],
  held: false,
  ...(agent && { from: { agent, at } }),
});

test("a batch says how many agents' messages waited, after Robert's text", () => {
  const now = at + 4 * 60_000;
  expect(
    batchText(
      [prompt("check the relay"), prompt("done", "cc-flow"), prompt("ok", "a")],
      now,
    ),
  ).toBe(
    [
      "check the relay",
      "2 messages from other agents waited in your queue:",
      "From [cc-flow](ama:cc-flow), sent 11:48 (4 min ago):\ndone",
      "From [a](ama:a), sent 11:48 (4 min ago):\nok",
    ].join("\n\n"),
  );
  // One message alone, or Robert's alone, gets no such line.
  expect(batchText([prompt("done", "cc-flow")], at)).toBe(
    "From [cc-flow](ama:cc-flow), sent 11:48:\ndone",
  );
  expect(batchText([prompt("one"), prompt("two")], at)).toBe("one\n\ntwo");
});
