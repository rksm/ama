import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editText, viewText } from "./edit.ts";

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

test("viewText opens a read-only file, returns while the editor runs, and removes the file once it exits", async () => {
  useRuntimeDir();
  const out = join(dir, "out");
  // Writes down the text of a read-only file, and runs until done shows up.
  const editor = `[ -w "$1" ] || cat "$1" >"${out}"; until [ -e "${dir}/done" ]; do sleep 0.05; done;`;
  await viewText(editor, "# A reply\n");
  expect(readFileSync(out, "utf8")).toBe("# A reply\n");
  const folders = () =>
    readdirSync(dir).filter((name) => name.startsWith("herdr-dashboard-"));
  expect(folders()).toHaveLength(1);
  writeFileSync(join(dir, "done"), "");
  for (let i = 0; i < 100 && folders().length; i++) await Bun.sleep(20);
  expect(folders()).toEqual([]);
});

test("viewText throws when the editor fails at once, and removes its file", async () => {
  useRuntimeDir();
  await expect(viewText("echo no display >&2; exit 1;", "x")).rejects.toThrow(
    "no display",
  );
  expect(readdirSync(dir)).toEqual([]);
});
