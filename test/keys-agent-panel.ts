// Browser check of the agent panel (src/page/agent-panel.ts) as a part of a
// buffer: a panel that ends leaves nothing behind in the document, and two
// panels of one agent in one document stay in sync and send a prompt once:
// the draft, the staged prompts, immediate-send, the sending state, an open
// edit in $EDITOR, and the question form's answers.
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
import { CHECK_MS } from "./fake-session.ts";
import page from "./fixtures/agent-panel.html";

setDefaultTimeout(CHECK_MS);

/** The prompts that reached the stand-in of the agent's prompt route. */
const prompts: { text: string }[] = [];
/** The answers that reached the stand-in of the agent's answer route. */
const answers: unknown[] = [];
/** The texts that reached the stand-in of $EDITOR, which keeps each open until closeEditor. */
const edits: string[] = [];
/** The steer-queue requests that reached the stand-in route. */
const steeredQueues: unknown[] = [];
let closeEditor = () => {};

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
    "/api/agents/m/p/answer": {
      POST: async (req) => {
        answers.push(await req.json());
        await Bun.sleep(500);
        return Response.json({});
      },
    },
    "/api/agents/m/p/stop": {
      POST: () => Response.json({ prompts: [{ id: "q1", text: "queued" }] }),
    },
    "/api/agents/m/p/steer-queue": {
      POST: async (req) => {
        steeredQueues.push(await req.json());
        return Response.json({
          ok: true,
          prompts: [
            { id: "q1", text: "first", images: [], held: false },
            { id: "q2", text: "second", images: [], held: false },
          ],
        });
      },
    },
    "/api/edit": {
      POST: async (req) => {
        edits.push((await req.json()).text);
        const closed = Promise.withResolvers<void>();
        closeEditor = closed.resolve;
        await closed.promise;
        return Response.json({ text: "edited" });
      },
    },
  },
  fetch: () => Response.json({ error: "Not found" }, { status: 404 }),
});

beforeAll(async () => {
  // stopChrome removes Chrome's folder.
  const dir = mkdtempSync(join(tmpdir(), "ama-agent-panel-"));
  await startChrome(dir, server.url.origin);
}, 60_000);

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

/** A panel's element, by its index in window.panels, also after an earlier one ended. */
const panel = (i: number) => `window.panels[${i}].node`;
const box = (i: number) => `${panel(i)}.querySelector("textarea")`;

test("two panels of one agent share an open edit in $EDITOR", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await js("window.make()");
  await js("window.make()");
  await js("window.panels[0].focus()");
  await type("draft");
  await until(`${box(1)}.value === "draft"`);

  await js("window.panels[0].edit()");
  await until(`${box(0)}.readOnly && ${box(1)}.readOnly`);
  // A panel that opens while the edit runs knows of it, and opens no second editor.
  await js("window.make()");
  expect(await js<boolean>(`${box(2)}.readOnly`)).toBe(true);
  await js("window.panels[2].edit()");
  // A stop in another panel puts the queued prompt after the editor's text.
  await js(
    `window.panels[1].update("working", null, "fake", { queue: [], rev: 0 })`,
  );
  await js("window.panels[1].stop()");
  await until(
    `${panel(1)}.querySelector("p.result").textContent.startsWith("Stopped")`,
  );
  expect(await js<string>(`${box(1)}.value`)).toBe("draft");

  // The panel that opened the edit ends before the editor closes.
  await js("window.end(0)");
  closeEditor();
  const after = JSON.stringify("edited\n\nqueued");
  await until(
    `${box(1)}.value === ${after} && ${box(2)}.value === ${after} && !${box(1)}.readOnly && !${box(2)}.readOnly`,
  );
  expect(edits).toEqual(["draft"]);
  await js(
    `window.panels[1].update("idle", null, "fake", { queue: [], rev: 0 })`,
  );
});

/** A question of the agent with two options and an "Other" field. */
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
      other: true,
    },
  ],
};
const ask = (i: number) =>
  js(
    `window.panels[${i}].update("blocked", ${JSON.stringify(question)}, "fake", { queue: [], rev: 0 })`,
  );
/** The fields of a panel's question form. */
const fields = (i: number) =>
  js<{ value: string; checked: boolean }[]>(
    `[...${panel(i)}.querySelectorAll(".question-form :is(input, textarea, select)")].map((f) => ({ value: f.value, checked: !!f.checked }))`,
  );
/** The radio button of option `n` in a panel's question form: "One", "Two", and "Other". */
const pick = (i: number, n: number) =>
  `${panel(i)}.querySelectorAll(".question-form input.pick")[${n}]`;

test("two panels of one agent share the answers in the question form and answer once", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await ask(await js<number>("window.make()"));
  await ask(await js<number>("window.make()"));

  await js(`${pick(0, 1)}.click()`);
  await until(`${pick(1, 1)}.checked`);
  // Typing in the other panel's "Other" field keeps the focus there.
  await js(`${panel(1)}.querySelector(".other-text").focus()`);
  await type("Three");
  await until(
    `${panel(0)}.querySelector(".other-text").value === "Three" && ${pick(0, 2)}.checked`,
  );
  expect(
    await js<boolean>(
      `document.activeElement === ${panel(1)}.querySelector(".other-text")`,
    ),
  ).toBe(true);
  // A panel that opens later shows them too.
  await ask(await js<number>("window.make()"));
  expect(await fields(2)).toEqual(await fields(0));

  // While the first panel's answer is on its way, the others send none.
  const next = (i: number) => `${panel(i)}.querySelector("button.next")`;
  await js("window.panels[0].answerQuestion()");
  await until(`${next(1)}.disabled && ${next(2)}.disabled`);
  await js("window.panels[1].answerQuestion()");
  await until(
    `${panel(0)}.querySelector("p.sent-notice").textContent === "Sent the answer."`,
  );
  expect(answers).toEqual([
    expect.objectContaining({
      callId: "c1",
      answers: [{ picks: [], text: "Three" }],
    }),
  ]);
});

test(`a panel that opens later shows the pick of an option while the "Other" field holds text, and sends it`, async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await ask(await js<number>("window.make()"));
  // Typing in "Other" picks it, and the pick of "Two" leaves the text.
  await js(`${panel(0)}.querySelector(".other-text").focus()`);
  await type("foo");
  await until(`${pick(0, 2)}.checked`);
  await js(`${pick(0, 1)}.click()`);
  await ask(await js<number>("window.make()"));
  expect(await fields(1)).toEqual(await fields(0));
  expect(await js<boolean>(`${pick(1, 1)}.checked`)).toBe(true);
  answers.length = 0;
  await js("window.panels[1].answerQuestion()");
  await until(
    `${panel(1)}.querySelector("p.sent-notice").textContent === "Sent the answer."`,
  );
  expect(answers).toEqual([
    expect.objectContaining({ answers: [{ picks: [1], text: "" }] }),
  ]);
});

test("two submits of one question's answer in two panels, in one task, send it once", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await ask(await js<number>("window.make()"));
  await ask(await js<number>("window.make()"));
  answers.length = 0;
  // The second panel has not heard of the first one's send yet.
  await js(
    "window.panels[0].answerQuestion(); window.panels[1].answerQuestion()",
  );
  await until(
    `${panel(0)}.querySelector("p.sent-notice").textContent === "Sent the answer."`,
  );
  expect(answers).toHaveLength(1);
});

test("new code keeps the answers of a question that its agent still waits on, and drops the others", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  // The store says that m/p waits on the question, and m/q on none: its
  // question ended. m/r closed.
  await js(`window.store.targets.set("m", {
    info: { id: "m", label: "m" },
    agents: new Map([["p", { question: { callId: "c1" } }], ["q", { question: null }]]),
  })`);
  for (const pane of ["p", "q", "r"]) {
    const i = await js<number>(`window.make(${JSON.stringify(pane)})`);
    await ask(i);
    await js(`${pick(i, 1)}.click()`);
  }
  const begun = await fields(0);
  await js("window.before = true");
  await js(
    `window.takeCode({ script: "new", style: "new", styleUrl: "/new.css" })`,
  );
  // The page reloads after a pause of 2 s.
  await until(
    "window.before === undefined && typeof window.make === 'function'",
  );
  for (const pane of ["p", "q", "r"])
    await ask(await js<number>(`window.make(${JSON.stringify(pane)})`));
  expect(await fields(0)).toEqual(begun);
  expect(await fields(1)).not.toEqual(begun);
  expect(await fields(2)).not.toEqual(begun);
});

test("every panel of the agent shows the answers that a reload kept", async () => {
  // The fields as they show at first, three radio buttons with the first
  // picked and the "Other" field, and with the second picked.
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await ask(await js<number>("window.make()"));
  const fresh = await fields(0);
  const begun = fresh.map((f, i) => ({ ...f, checked: i === 1 }));
  expect(begun).not.toEqual(fresh);

  // A reload kept the begun answers.
  const detour = new URL("/not-a-page", server.url).href;
  await load(detour);
  await until(`location.href === ${JSON.stringify(detour)}`);
  await js(`sessionStorage.setItem("ama-reload", JSON.stringify({
    version: 1,
    path: "/",
    parts: { answers: ${JSON.stringify([{ agent: "m/p", callId: "c1", fields: begun }])} },
  }))`);
  await cdp("Page.navigate", { url: server.url.href });
  await until("typeof window.make === 'function'");
  await ask(await js<number>("window.make()"));
  expect(await fields(0)).toEqual(begun);
  await ask(await js<number>("window.make()"));
  expect(await fields(1)).toEqual(begun);
});

test("the steer-all bar shows while working with non-held queued prompts and posts steer-queue", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  steeredQueues.length = 0;
  await js("window.make()");
  // Only a held prompt: bar stays hidden.
  await js(`window.panels[0].update("working", null, "fake", {
    queue: [{ id: "old", text: "held one", images: [], held: true }],
    rev: 1,
  })`);
  expect(
    await js<boolean>(`document.querySelector(".queue-actions").hidden`),
  ).toBe(true);
  // Two prompts that are not held, beside the held one: the line counts them.
  await js(`window.panels[0].update("working", null, "fake", {
    queue: [
      { id: "old", text: "held one", images: [], held: true },
      { id: "q1", text: "first", images: [], held: false },
      { id: "q2", text: "second", images: [], held: false },
    ],
    rev: 2,
  })`);
  expect(
    await js<boolean>(`document.querySelector(".queue-actions").hidden`),
  ).toBe(false);
  expect(
    await js<string>(`document.querySelector(".queue-count").textContent`),
  ).toBe("2 queued");
  // Clicking the button sends steer-queue and reports the result.
  await js(`document.querySelector(".steer-queue").click()`);
  await until(
    `document.querySelector(".result").textContent.includes("Steered 2 queued prompts")`,
  );
  expect(steeredQueues).toHaveLength(1);
  // Idle hides the bar even if prompts remain in the update.
  await js(`window.panels[0].update("idle", null, "fake", {
    queue: [{ id: "q1", text: "first", images: [], held: false }],
    rev: 3,
  })`);
  expect(
    await js<boolean>(`document.querySelector(".queue-actions").hidden`),
  ).toBe(true);
});

test("a long queue lists its first three prompts, and more… and less show and fold the rest", async () => {
  await load(server.url.href);
  await until("typeof window.make === 'function'");
  await js("window.make()");
  const update = (count: number, rev: number) =>
    js(`window.panels[0].update("working", null, "fake", {
      queue: Array.from({ length: ${count} }, (_, i) => ({ id: "q" + i, text: "prompt " + i, images: [], held: false })),
      rev: ${rev},
    })`);
  const shown = () =>
    js<string[]>(
      `[...document.querySelectorAll(".queue li")].filter((li) => li.offsetParent).map((li) => li.firstChild.textContent)`,
    );
  const more = () =>
    js<{ hidden: boolean; text: string }>(
      `(() => { const b = document.querySelector(".queue-more"); return { hidden: b.hidden, text: b.textContent }; })()`,
    );
  await update(3, 1);
  expect(await shown()).toHaveLength(3);
  expect((await more()).hidden).toBe(true);
  await update(5, 2);
  expect(await shown()).toEqual([
    "Queued: prompt 0",
    "Queued: prompt 1",
    "Queued: prompt 2",
  ]);
  expect(await more()).toEqual({ hidden: false, text: "more… (2)" });
  await js(`document.querySelector(".queue-more").click()`);
  expect(await shown()).toHaveLength(5);
  expect((await more()).text).toBe("less");
  // A new prompt keeps the list open.
  await update(6, 3);
  expect(await shown()).toHaveLength(6);
  await js(`document.querySelector(".queue-more").click()`);
  expect(await shown()).toHaveLength(3);
  expect((await more()).text).toBe("more… (3)");
});
