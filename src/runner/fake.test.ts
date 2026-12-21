import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { AdapterEvent, History } from "./adapter.ts";
import { FAKE_HARNESS, fakeMcpServers, startFake } from "./fake.ts";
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

test("the fake's MCP servers come from AMA_FAKE_MCP, and its calls change them", async () => {
  const logs: string[] = [];
  expect(fakeMcpServers('{"name":"x"}', (line) => logs.push(line))).toEqual([]);
  expect(logs[0]).toStartWith("fake: AMA_FAKE_MCP is no list of MCP servers");

  const events: AdapterEvent[] = [];
  const adapter = await startFake({
    command: process.execPath,
    args: [FAKE_HARNESS],
    cwd: tmpdir(),
    dir: tmpdir(),
    env: {
      PATH: process.env.PATH ?? "",
      AMA_FAKE_MCP: JSON.stringify([
        { name: "a", status: "failed", error: "down" },
        { name: "b", status: "failed", reconnectError: "still down" },
        { name: "c", status: "needs-auth", loginError: "denied", loginMs: 0 },
        { name: "d", status: "disabled" },
      ]),
    },
    from: null,
    model: null,
    effort: null,
    permissionMode: null,
    onEvent: (event) => events.push(event),
    log: () => {},
    spawn: holderHere().link().spawn,
    attach: null,
  });
  const issues = () => events.findLast((e) => e.type === "mcp-issues");
  expect(issues()).toEqual({
    type: "mcp-issues",
    issues: [
      { name: "a", status: "failed", error: "down" },
      { name: "b", status: "failed" },
      { name: "c", status: "needs-auth" },
    ],
  });
  await adapter.mcpReload?.();
  expect(issues()).toEqual({
    type: "mcp-issues",
    issues: [
      { name: "b", status: "failed", error: "still down" },
      { name: "c", status: "needs-auth" },
    ],
  });
  await expect(adapter.mcpReconnect?.("d")).rejects.toThrow("is disabled");
  await expect(adapter.mcpReconnect?.("e")).rejects.toThrow(
    "the fake has no MCP server e",
  );
  const login = await adapter.mcpOAuthLogin?.("c");
  expect(await login?.done).toEqual({ ok: false, error: "denied" });
  await adapter.mcpToggle?.("d", true);
  expect((await adapter.mcpStatus?.())?.find((s) => s.name === "d")).toEqual({
    name: "d",
    status: "connected",
  });
  await adapter.stop();
});
