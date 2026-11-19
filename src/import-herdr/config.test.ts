import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseConfig } from "../server/config.ts";
import { convertConfig } from "./config.ts";

const text = readFileSync(
  new URL("fixtures/config.yaml", import.meta.url),
  "utf8",
);
const machines = [
  { label: "agent-1", ssh: "agent-1", session: "agent-1" },
  { label: "tuxedo", ssh: "robert@tuxedo", session: "tuxedo" },
];
// cl is an alias of a shell, no program.
const isProgram = (word: string) => word !== "cl";

test("agent-commands becomes profiles, Herdr's machines machines, and focus-hook and the keys of Focus and Show terminal go", () => {
  const { text: converted, notes } = convertConfig(text, machines, isProgram);
  expect(converted).toBe(`# My settings.
open-links: desktop
# Two shells' aliases and one program.
labels:
  rules:
  - label: herdr
    folder: ~/projects/ai/herdr*

keys:
  overview:
    refresh: [r]
  conversation:

# From agent-commands.
profiles:
  codex:
    command: "codex"
    args: ["--search"]

# From Herdr's machine list.
machines:
  - label: "agent-1"
    ssh: "agent-1"
    session: "agent-1"
  - label: "tuxedo"
    ssh: "robert@tuxedo"
    session: "tuxedo"
`);
  expect(notes).toHaveLength(2);
  expect(notes[0]).toContain('agent-commands.claude "cl" names no program');
  expect(notes[1]).toContain("passes --search to codex");
  const config = parseConfig(converted);
  expect(config.profiles.codex?.args).toEqual(["--search"]);
  expect(config.profiles.codex?.permissionMode).toBe("full-access");
  expect(config.profiles.claude?.command).toBe("claude");
  expect(config.machines.map((m) => m.session)).toEqual(["agent-1", "tuxedo"]);
});

test("a second conversion changes nothing", () => {
  const once = convertConfig(text, machines, isProgram).text;
  const twice = convertConfig(once, machines, isProgram);
  expect(twice.text).toBe(once);
  expect(twice.notes).toEqual([]);
});

test("a file without agent-commands and no machines stays as it is", () => {
  const { text: converted, notes } = convertConfig(
    "open-links: desktop\n",
    [],
    isProgram,
  );
  expect(converted).toBe("open-links: desktop\n");
  expect(notes).toEqual([]);
});

test("a line that names focus outside the keys section stays", () => {
  const prompt =
    "summaries:\n  prompt: |\n    focus: the work\nkeys:\n  overview:\n    focus: [F]\n";
  expect(convertConfig(prompt, [], isProgram).text).toBe(
    "summaries:\n  prompt: |\n    focus: the work\nkeys:\n  overview:\n",
  );
});
