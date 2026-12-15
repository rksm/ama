import { expect, test } from "bun:test";
import { noticeText, readAgentMessages } from "../view/agent-messages.ts";
import { batchText, midTurnMessages, readSender, steerText } from "./queue.ts";
import type { QueuedPrompt } from "./record.ts";

const at = new Date(2026, 11, 15, 11, 48).getTime();
const prompt = (
  text: string,
  agent?: string,
  machine?: string,
): QueuedPrompt => ({
  id: text,
  text,
  images: [],
  held: false,
  ...(agent && { from: { agent, ...(machine && { machine }), at } }),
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

test("a sender on another machine links with its host name", () => {
  expect(readSender("cc-flow")).toEqual({ agent: "cc-flow" });
  expect(readSender("agent-1:cc-flow")).toEqual({
    agent: "cc-flow",
    machine: "agent-1",
  });
  for (const bad of ["Not An ID", ":cc-flow", "a b:cc-flow", "a:b:c", ""]) {
    expect(readSender(bad)).toBeNull();
  }
  expect(batchText([prompt("done", "cc-flow", "agent-1")], at)).toBe(
    "From [agent-1:cc-flow](ama:agent-1:cc-flow), sent 11:48:\ndone",
  );
});

test("mid-turn, agents' plain messages go as a steer or a notice", () => {
  const queue = [
    prompt("check the relay"),
    prompt("done", "cc-flow"),
    prompt("/compact", "cc-flow"),
    prompt("ok", "flow-port"),
    prompt("more", "cc-flow"),
  ];
  const waiting = midTurnMessages(queue);
  expect(waiting.map((p) => p.text)).toEqual(["done", "ok", "more"]);
  expect(steerText(waiting.slice(0, 1), at)).toBe(
    "A message from another agent came while you worked. Finish your current step first, then decide whether and how to respond:\n\nFrom [cc-flow](ama:cc-flow), sent 11:48:\ndone",
  );
  const senders = waiting.flatMap((p) => (p.from ? [p.from] : []));
  expect(noticeText(senders, "lead-x")).toBe(
    "ama: 3 messages wait in your queue, from cc-flow (2), flow-port. Finish your current step first, then decide whether to read them now with `ama agent steer-queue lead-x`. Otherwise they come as one prompt when your turn ends.",
  );
  expect(noticeText(senders.slice(0, 1), "lead-x")).toBe(
    "ama: a message waits in your queue, from cc-flow. Finish your current step first, then decide whether to read it now with `ama agent steer-queue lead-x`. Otherwise it comes when your turn ends.",
  );
});

test("the page reads back what the runner wrote", () => {
  const now = at + 4 * 60_000;
  const batch = batchText(
    [
      prompt("check the relay\n\nand the gate"),
      prompt("done\n\n- 73 tests", "cc-flow"),
      prompt("ok", "flow-port", "agent-1"),
    ],
    now,
  );
  const read = readAgentMessages(batch);
  expect(read?.mine).toBe("check the relay\n\nand the gate");
  expect(batch.startsWith(read?.mine ?? "-")).toBe(true);
  expect(read?.messages).toEqual([
    {
      from: "cc-flow",
      sent: "11:48",
      waited: 4,
      text: "done\n\n- 73 tests",
      line: 7,
    },
    {
      from: "agent-1:flow-port",
      sent: "11:48",
      waited: 4,
      text: "ok",
      line: 12,
    },
  ]);
  expect(batch.split("\n")[7]).toBe("done");
  expect(batch.split("\n")[12]).toBe("ok");
  const steered = readAgentMessages(steerText([prompt("hi", "cc-flow")], at));
  expect(steered).toEqual({
    mine: "",
    messages: [
      { from: "cc-flow", sent: "11:48", waited: 0, text: "hi", line: 3 },
    ],
  });
});
