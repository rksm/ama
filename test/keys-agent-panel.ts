// Browser check of the agent panel (src/page/agent-panel.ts) as a part of a
// buffer: a panel that ends leaves nothing behind in the document, and two
// panels of one agent in one document stay in sync and send a prompt once.
// `just keys` runs it with the other key checks. The page is a fixture of its own,
// test/fixtures/agent-panel.html, with stand-ins for the server's routes, so
// the check needs no dashboard and no agents.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cdp,
  js,
  load,
  startChrome,
  stopChrome,
  type,
  until,
} from "./browser.ts";
import page from "./fixtures/agent-panel.html";

setDefaultTimeout(15_000);

/** The prompts that reached the stand-in of the agent's prompt route. */
const prompts: { text: string }[] = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  development: { hmr: false },
  routes: {
    "/": page,
    // The answer comes late, so the second panel tries while the prompt is on its way.
    "/api/agents/m/p/prompt": {
      POST: async (req) => {
        prompts.push(await req.json());
        await Bun.sleep(500);
        return Response.json({});
      },
    },
  },
  fetch: () => Response.json({ error: "Not found" }, { status: 404 }),
});

beforeAll(async () => {
  // stopChrome removes Chrome's folder.
  const dir = mkdtempSync(join(tmpdir(), "ama-agent-panel-"));
  await startChrome(dir, server.url.origin);
});

afterAll(async () => {
  await stopChrome();
  await server.stop();
});

/** The listeners on the window and on the document. */
async function globalListeners(): Promise<number> {
  let count = 0;
  for (const expression of ["window", "document"]) {
    const { result } = await cdp<{ result: { objectId: string } }>(
      "Runtime.evaluate",
      { expression },
    );
    const { listeners } = await cdp<{ listeners: unknown[] }>(
      "DOMDebugger.getEventListeners",
      { objectId: result.objectId },
    );
    count += listeners.length;
  }
  return count;
}

test("a panel that ends leaves nothing behind", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  // The first panel brings OverType's listeners on the document, once for
  // the document, and its styles.
  await js("window.end(window.make())");
  await js(
    "document.querySelector('style.overtype-styles').dataset.first = 'yes'",
  );
  const before = await globalListeners();
  expect(await js<number>("window.listening()")).toBe(0);
  expect(await js<number>("window.observing()")).toBe(0);

  const first = await js<number>("window.make()");
  await js(`window.make()`);
  expect(await globalListeners()).toBeGreaterThan(before);
  expect(await js<number>("window.listening()")).toBe(2);
  expect(await js<number>("window.observing()")).toBe(2);
  // Each editor finds OverType's styles in place.
  expect(
    await js<string[]>(
      "[...document.querySelectorAll('style.overtype-styles')].map((s) => s.dataset.first)",
    ),
  ).toEqual(["yes"]);

  await js(`window.end(${first})`);
  await js(`window.end(${first + 1})`);
  expect(await globalListeners()).toBe(before);
  expect(await js<number>("window.listening()")).toBe(0);
  expect(await js<number>("window.observing()")).toBe(0);
  expect(
    await js<number>("document.querySelectorAll('.agent-panel').length"),
  ).toBe(0);
});

test("two panels of one agent stay in sync and send a prompt once", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await js("window.make()");
  await js("window.make()");
  const box = (i: number) =>
    `document.querySelectorAll('.agent-panel textarea')[${i}]`;
  const staged = (shows: string) =>
    `[...document.querySelectorAll('.agent-panel p.staged')].every((p) => ${shows})`;
  const sendButton = (i: number) =>
    `document.querySelectorAll('.agent-panel button.send')[${i}]`;

  await js("window.panels[0].focus()");
  await type("hello");
  await until(`${box(1)}.value === "hello"`);

  await js("window.panels[1].stagePrompt()");
  await until(
    `${box(0)}.value === "" && ${staged(`!p.hidden && p.textContent === "1 staged"`)}`,
  );
  await js("window.panels[0].popStagedPrompt()");
  await until(`${box(1)}.value === "hello" && ${staged("p.hidden")}`);

  await js(`window.panels[0].immediateSend["immediate-send-off"]()`);
  await until(
    `!window.retSends[1] && ${sendButton(1)}.classList.contains("outline")`,
  );
  await js(`window.panels[0].immediateSend["immediate-send-on"]()`);
  await until(`window.retSends[1]`);

  // The second panel waits while the first one's prompt is on its way, and
  // then shows it sent: its box empties too.
  await js("window.panels[0].send()");
  await until(`${sendButton(1)}.disabled`);
  await js("window.panels[1].send()");
  await until(
    `${box(0)}.value === "" && ${box(1)}.value === "" && !${sendButton(1)}.disabled`,
  );
  expect(prompts.map((p) => p.text)).toEqual(["hello"]);
  expect(await js<string[]>("window.notices")).toEqual([]);
});

test("a panel that ends while its prompt is on its way still tells the others", async () => {
  prompts.length = 0;
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await js("window.make()");
  await js("window.make()");
  await js("window.panels[0].focus()");
  await type("bye");
  const second = `document.querySelectorAll('.agent-panel')[1]`;
  await until(`${second}.querySelector('textarea').value === "bye"`);
  await js("window.panels[0].send()");
  await until(`${second}.querySelector('button.send').disabled`);
  await js("window.end(0)");
  // The panel that is left is now the only one in the document.
  const left = `document.querySelector('.agent-panel')`;
  await until(
    `${left}.querySelector('textarea').value === "" && !${left}.querySelector('button.send').disabled`,
  );
  expect(prompts.map((p) => p.text)).toEqual(["bye"]);
  expect(
    await js<string>("localStorage.getItem('herdr-dashboard-draft:m/p')"),
  ).toBeNull();
});

test("only the first panel after a reload takes the answers that the reload kept", async () => {
  const question = {
    agent: "claude",
    tool: "AskUserQuestion",
    callId: "c1",
    questions: [
      {
        id: "Which?",
        header: "Pick",
        question: "Which?",
        options: ["One", "Two"].map((label) => ({
          label,
          description: "",
          preview: "",
        })),
        multiSelect: false,
        other: false,
      },
    ],
  };
  const ask = (i: number) =>
    js(
      `window.panels[${i}].update("blocked", ${JSON.stringify(question)}, "fake", [])`,
    );
  const fields = (i: number) =>
    js<{ value: string; checked: boolean }[]>(
      `[...window.panels[${i}].node.querySelectorAll(".question-form :is(input, textarea, select)")].map((f) => ({ value: f.value, checked: !!f.checked }))`,
    );
  // The fields as they show at first, two radio buttons with the first
  // picked, and with the second picked.
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await ask(await js<number>("window.make()"));
  const fresh = await fields(0);
  const begun = fresh.map((f) => ({ ...f, checked: !f.checked }));
  expect(begun).not.toEqual(fresh);

  // A reload kept the begun answers.
  const detour = new URL("/not-a-page", server.url).href;
  await load(detour);
  await until(`location.href === ${JSON.stringify(detour)}`);
  await js(`sessionStorage.setItem("ama-reload", JSON.stringify({
    version: 1,
    path: "/",
    parts: { answers: ${JSON.stringify({ agent: "m/p", callId: "c1", fields: begun })} },
  }))`);
  await cdp("Page.navigate", { url: server.url.href });
  await until("typeof window.make === 'function'");
  await ask(await js<number>("window.make()"));
  expect(await fields(0)).toEqual(begun);
  await ask(await js<number>("window.make()"));
  expect(await fields(1)).toEqual(fresh);
});
