import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editText } from "./edit.ts";

// editText puts its file in XDG_RUNTIME_DIR, which each test points here.
const runtimeDir = process.env.XDG_RUNTIME_DIR;
let dir = "";
afterEach(() => {
  if (runtimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = runtimeDir;
  rmSync(dir, { recursive: true, force: true });
});
function useRuntimeDir(): void {
  dir = mkdtempSync(join(tmpdir(), "herdr-dashboard-edit-"));
  process.env.XDG_RUNTIME_DIR = dir;
}

test("editText returns what the editor saved, without the final line breaks, and removes its file", async () => {
  useRuntimeDir();
  // The shell splits the command into words, as with $EDITOR.
  const editor = "sed -i s/draft/edited/";
  expect(await editText(editor, "# The draft\n\nMore.\n\n")).toBe(
    "# The edited\n\nMore.",
  );
  expect(readdirSync(dir)).toEqual([]);
});

test("editText throws with the editor's error output, and removes its file", async () => {
  useRuntimeDir();
  await expect(editText("echo no display >&2; exit 1;", "x")).rejects.toThrow(
    "no display",
  );
  await expect(editText("false", "x")).rejects.toThrow(
    "the editor exited with 1",
  );
  expect(readdirSync(dir)).toEqual([]);
});
