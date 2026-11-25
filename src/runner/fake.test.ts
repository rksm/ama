import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { AdapterEvent, History } from "./adapter.ts";
import { FAKE_HARNESS, startFake } from "./fake.ts";
import { holderHere } from "./held.ts";

/** A history with no items, which a harness switch would hand on. */
const HISTORY: History = {
  items: [],
  marker: { id: "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10", text: "" },
};

test("the fake harness starts a new conversation from a history", async () => {
  const events: AdapterEvent[] = [];
  let ready = () => {};
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const holder = holderHere().link();
  let argv: string[] = [];
  const adapter = await startFake({
    command: process.execPath,
    args: [FAKE_HARNESS],
    cwd: tmpdir(),
    dir: tmpdir(),
    env: { PATH: process.env.PATH ?? "" },
    from: { history: HISTORY },
    model: null,
    effort: null,
    permissionMode: null,
    onEvent: (event) => {
      events.push(event);
      if (event.type === "activity") ready();
    },
    log: () => {},
    spawn: (spec) => {
      argv = spec.argv;
      return holder.spawn(spec);
    },
    attach: null,
  });
  await started;
  await adapter.stop();
  // No resume and no fork.
  expect(argv).toEqual([process.execPath, FAKE_HARNESS]);
  const conversation = events.find((e) => e.type === "conversation");
  expect(
    conversation?.type === "conversation" && conversation.conversation.value,
  ).toBeTruthy();
});
