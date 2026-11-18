import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { type Source, type TerminalState, terminalBlock } from "./terminal.ts";

// The block runs against fakes: a read whose answers the test gives, a block
// that keeps its text, a switch, and a small document with the calls that
// terminal.ts and renderAnsi make. Bun has no localStorage, so the switch
// starts off.

interface Read {
  source: Source;
  answer: (text: string) => void;
  fail: (err: Error) => void;
}

let reads: Read[];
let visibility: () => void;
let page: { visibilityState: string };

beforeEach(() => {
  jest.useFakeTimers();
  reads = [];
  visibility = () => {};
  page = { visibilityState: "visible" };
  const fragment = () => ({
    text: "",
    append(node: string | { textContent: string }) {
      this.text += typeof node === "string" ? node : node.textContent;
    },
  });
  globalThis.document = {
    get visibilityState() {
      return page.visibilityState;
    },
    addEventListener: (_type: string, listener: () => void) => {
      visibility = listener;
    },
    createDocumentFragment: fragment,
    createElement: () => ({ style: {}, textContent: "" }),
  } as unknown as Document;
});

afterEach(() => {
  jest.useRealTimers();
  // Bun runs every test file in one process.
  delete (globalThis as { document?: unknown }).document;
});

function setup() {
  const block = {
    text: "",
    replaceChildren(nodes?: { text: string }) {
      this.text = nodes?.text ?? "";
    },
  };
  const toggle = {
    checked: false,
    change: () => {},
    addEventListener(_type: string, listener: () => void) {
      this.change = listener;
    },
  };
  const terminal = terminalBlock(
    block as unknown as HTMLElement,
    toggle as unknown as HTMLInputElement,
    (source) =>
      new Promise((answer, fail) => reads.push({ source, answer, fail })),
  );
  return { block, toggle, update: terminal.update };
}

/** Answers the newest read and lets the block handle the answer. */
async function answer(text: string): Promise<void> {
  reads.at(-1)?.answer(text);
  await settled();
}

async function fail(): Promise<void> {
  reads.at(-1)?.fail(new Error("boom"));
  await settled();
}

async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

const noTranscript = (
  status: string | null,
  remote = false,
): TerminalState => ({
  transcript: false,
  status,
  remote,
  pane: true,
});

test("a change during a read gives exactly one more read", async () => {
  const { block, update } = setup();
  update(noTranscript("idle"));
  expect(reads.map((r) => r.source)).toEqual(["recent"]);
  update(noTranscript("blocked"));
  update(noTranscript("idle"));
  expect(reads).toHaveLength(1);
  await answer("first");
  expect(reads).toHaveLength(2);
  await answer("second");
  jest.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(2);
  expect(block.text).toBe("second");
});

test("an answer for the old source is dropped", async () => {
  const { block, toggle, update } = setup();
  toggle.checked = true;
  update({ transcript: true, status: "idle", remote: false, pane: true });
  expect(reads.map((r) => r.source)).toEqual(["visible"]);
  // A new session without a transcript.
  update(noTranscript("idle"));
  await answer("the visible screen");
  expect(block.text).toBe("");
  expect(reads.map((r) => r.source)).toEqual(["visible", "recent"]);
  await answer("the recent lines");
  expect(block.text).toBe("the recent lines");

  // Turning the switch off for a page with a transcript empties the block.
  update({ transcript: true, status: "idle", remote: false, pane: true });
  await answer("visible again");
  toggle.checked = false;
  toggle.change();
  expect(block.text).toBe("");
  expect(reads).toHaveLength(3);
});

test("an agent without a pane, as a runner's, reads nothing", async () => {
  const { toggle, update } = setup();
  toggle.checked = true;
  update({ ...noTranscript("working"), pane: false });
  update({ transcript: true, status: "idle", remote: false, pane: false });
  jest.advanceTimersByTime(60_000);
  expect(reads).toEqual([]);
});

test("a working agent polls every 2 s", async () => {
  const { update } = setup();
  update(noTranscript("working"));
  await answer("one");
  jest.advanceTimersByTime(1_999);
  expect(reads).toHaveLength(1);
  jest.advanceTimersByTime(1);
  expect(reads).toHaveLength(2);
  await answer("two");
  jest.advanceTimersByTime(2_000);
  expect(reads).toHaveLength(3);
});

test("a working agent on a remote machine polls every 10 s", async () => {
  const { update } = setup();
  update(noTranscript("working", true));
  await answer("one");
  jest.advanceTimersByTime(9_999);
  expect(reads).toHaveLength(1);
  jest.advanceTimersByTime(1);
  expect(reads).toHaveLength(2);
});

test("an idle agent gets one read and no polls", async () => {
  const { update } = setup();
  update(noTranscript("working"));
  await answer("working");
  update(noTranscript("idle"));
  expect(reads).toHaveLength(2);
  await answer("idle");
  jest.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(2);
});

test("no read goes while the page is hidden or the status is null", async () => {
  const { update } = setup();
  update(noTranscript(null));
  expect(reads).toHaveLength(0);

  page.visibilityState = "hidden";
  update(noTranscript("working"));
  expect(reads).toHaveLength(0);
  page.visibilityState = "visible";
  visibility();
  expect(reads).toHaveLength(1);
  await answer("shown");

  // Hiding the page stops the polls.
  page.visibilityState = "hidden";
  visibility();
  jest.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(1);
  page.visibilityState = "visible";
  visibility();
  expect(reads).toHaveLength(2);
});

test("a failed read keeps the last screen, then the status turns null", async () => {
  const { block, update } = setup();
  update(noTranscript("working"));
  await answer("the last screen");
  jest.advanceTimersByTime(2_000);
  await fail();
  expect(block.text).toBe("the last screen");
  // The loop goes on after the failure.
  jest.advanceTimersByTime(2_000);
  expect(reads).toHaveLength(3);
  update(noTranscript(null));
  await fail();
  expect(block.text).toBe("the last screen");
  jest.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(3);
});

test("a failed read keeps the last screen, after the status turned null", async () => {
  const { block, update } = setup();
  update(noTranscript("working"));
  await answer("the last screen");
  jest.advanceTimersByTime(2_000);
  update(noTranscript(null));
  await fail();
  expect(block.text).toBe("the last screen");
  jest.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(2);
});

test("an empty block shows the error until a read works", async () => {
  const { block, update } = setup();
  update(noTranscript("working"));
  await fail();
  expect(block.text).toBe("Could not read the pane: boom");
  jest.advanceTimersByTime(2_000);
  await answer("the screen");
  expect(block.text).toBe("the screen");
});
