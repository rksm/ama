import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Closed } from "../runner/record.ts";
import { removeScratchFolder, scratchFolder } from "./scratch.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ama-scratch-test-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const closed = (by: Closed["by"]): Closed => ({
  at: 0,
  by,
  reason: "",
  turn: false,
  call: null,
});

test("scratch-dir counts ~/ from the home folder", () => {
  expect(scratchFolder("~/s")).toBe(join(homedir(), "s"));
  expect(scratchFolder("/tmp/s")).toBe("/tmp/s");
});

test("only a close on request deletes the agent's own scratch folder, with its files", async () => {
  const folder = join(dir, "a1");
  mkdirSync(join(folder, "sub"), { recursive: true });
  writeFileSync(join(folder, "sub", "notes.txt"), "x");
  // A reboot's close keeps it for the resume, and an agent in another folder
  // takes nothing.
  await removeScratchFolder(dir, {
    id: "a1",
    cwd: folder,
    closed: closed("shutdown"),
  });
  await removeScratchFolder(dir, {
    id: "a1",
    cwd: dir,
    closed: closed("request"),
  });
  await removeScratchFolder(dir, {
    id: "a2",
    cwd: folder,
    closed: closed("request"),
  });
  expect(existsSync(folder)).toBe(true);
  await removeScratchFolder(dir, {
    id: "a1",
    cwd: folder,
    closed: closed("request"),
  });
  expect(existsSync(folder)).toBe(false);
  expect(existsSync(dir)).toBe(true);
});
