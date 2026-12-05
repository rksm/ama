import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "./config.ts";
import {
  askCopilot,
  copilotStatus,
  insertedTexts,
  setCopilotLog,
  stopCopilot,
  suggest,
} from "./copilot.ts";
import { LogBuffer } from "./log-buffer.ts";
import type { Store } from "./state.ts";

test("Copilot's items give the texts that only add at the cursor", () => {
  const text = "# Title\n\nPlease add now";
  const item = (insertText: string, from: number, to: number) => ({
    insertText,
    range: {
      start: { line: 2, character: from },
      end: { line: 2, character: to },
    },
  });
  // The cursor is after "Please add ".
  const cursor = text.length - 3;
  expect(
    insertedTexts(text, cursor, [
      // From the line's start to the cursor, and to the line's end.
      item("Please add a test\nand run it", 0, 11),
      item("Please add a test now", 0, 14),
      // The same text twice, a changed start, a changed end, and no text.
      item("add a test\nand run it", 7, 11),
      item("Please remove it", 0, 11),
      item("Please add a test later", 0, 14),
      item("Please add ", 0, 11),
    ]),
  ).toEqual(["a test\nand run it", "a test "]);
  expect(insertedTexts("ab", 2, [])).toEqual([]);
});

const FAKE = join(import.meta.dir, "fixtures", "fake-copilot.ts");
const dir = mkdtempSync(join(tmpdir(), "herdr-dashboard-copilot-"));
afterAll(() => {
  stopCopilot();
  rmSync(dir, { recursive: true });
});
/** The command of a stand-in language server with its own log, and the log's lines. */
function standIn(name: string, ...args: string[]) {
  const log = join(dir, name);
  return {
    command: [process.execPath, FAKE, log, ...args],
    lines: () => readFileSync(log, "utf8").trim().split("\n"),
  };
}
const ask = (command: string[], draft: string, signal?: AbortSignal) =>
  askCopilot(
    {
      before: "# Title\n\n",
      draft,
      after: "\n\nEnd",
      cursor: draft.length,
      more: false,
    },
    command,
    signal ?? new AbortController().signal,
  );

test("One language server answers the requests, and a restart or another command starts another", async () => {
  const first = standIn("first");
  expect(await ask(first.command, "Please")).toEqual([" done"]);
  expect(await ask(first.command, "Ünï\nnext")).toEqual([" done"]);
  expect(first.lines()).toEqual(["start"]);
  stopCopilot();
  expect(await ask(first.command, "again")).toEqual([" done"]);
  expect(first.lines()).toEqual(["start", "start"]);
  const second = standIn("second");
  expect(await ask(second.command, "x")).toEqual([" done"]);
  expect(second.lines()).toEqual(["start"]);
});

test("An aborted request is cancelled, and the language server goes on", async () => {
  const server = standIn("abort");
  await ask(server.command, "x");
  const abort = new AbortController();
  const asked = ask(server.command, "slow", abort.signal);
  await Bun.sleep(50);
  abort.abort();
  await expect(asked).rejects.toThrow("aborted");
  expect(await ask(server.command, "y")).toEqual([" done"]);
  expect(server.lines()).toEqual(["start", "cancel"]);
});

test("A failed setup fails the next requests at once, without another start", async () => {
  const server = standIn("login", "NotSignedIn");
  await expect(ask(server.command, "x")).rejects.toThrow("not signed in");
  await expect(ask(server.command, "x")).rejects.toThrow("not signed in");
  await Bun.sleep(50);
  expect(server.lines()).toEqual(["start"]);
  // copilot-restart forgets the failure, so the next request starts again.
  stopCopilot();
  await expect(ask(server.command, "x")).rejects.toThrow("not signed in");
  expect(server.lines()).toEqual(["start", "start"]);
  await expect(ask(["/no/such/copilot"], "x")).rejects.toThrow("ENOENT");
});

test("The route checks the body and the switch", async () => {
  const store = (copilot: boolean) =>
    ({
      getConfig: () => ({
        completion: { ...DEFAULT_CONFIG.completion, copilot },
      }),
    }) as Store;
  const post = (body: unknown, on = true) =>
    suggest(
      new Request("http://127.0.0.1/api/copilot", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { timeout: () => {} },
      store(on),
      async ({ before, draft, after }) => [before + draft + after],
    );
  const body = { before: "a", draft: "bc", after: "d", cursor: 2, more: false };
  expect(await (await post(body)).json()).toEqual({ texts: ["abcd"] });
  expect((await post({ ...body, after: undefined })).status).toBe(400);
  expect((await post(body, false)).status).toBe(409);
  expect((await post({ ...body, cursor: 3 })).status).toBe(400);
  expect((await post({ ...body, more: 1 })).status).toBe(400);
  expect((await post("x")).status).toBe(400);
});

test("setCopilotLog and copilotStatus track lifecycle, pid, and completion count", async () => {
  stopCopilot();
  const log = new LogBuffer(50);
  setCopilotLog(log);
  try {
    const server = standIn("status-hook");
    const before = copilotStatus().completions;
    expect(await ask(server.command, "hello")).toEqual([" done"]);
    const st = copilotStatus();
    expect(st.running).toBe(true);
    expect(typeof st.pid).toBe("number");
    expect(st.completions).toBe(before + 1);
    expect(log.slice().entries.some((e) => e.text.includes("ready"))).toBe(
      true,
    );
  } finally {
    stopCopilot();
    setCopilotLog(null);
  }
  expect(copilotStatus().running).toBe(false);
});
