// `ama import-herdr config`: Robert's config.yaml for the runners. Herdr typed
// agent-commands' lines into a shell, and the runners start profiles, so each
// line that names a program becomes the profile of its harness. Herdr's
// machine list becomes machines. Focus is gone, so focus-hook goes, and so
// do the keys of Focus and Show terminal. The text stays as it is apart from
// that, so the comments stay too.

import { parseConfig } from "../server/config.ts";

/** A machine as config.yaml's machines list it. */
export interface Machine {
  label: string;
  ssh: string;
  session: string;
}

/**
 * The config text converted, and notes on what Robert should check. A
 * second conversion of the result changes nothing. `isProgram` says whether
 * a word names a program on the PATH.
 */
export function convertConfig(
  text: string,
  machines: Machine[],
  isProgram: (word: string) => boolean,
): { text: string; notes: string[] } {
  const data = (Bun.YAML.parse(text) ?? {}) as Record<string, unknown>;
  const notes: string[] = [];
  const profiles: string[] = [];
  const profileValues: Record<string, unknown> = {};
  const commands = (data["agent-commands"] ?? {}) as Record<string, unknown>;
  for (const [harness, line] of Object.entries(commands)) {
    const [command = "", ...args] = String(line).trim().split(/\s+/);
    if (command === harness && args.length === 0) continue;
    if (!isProgram(command)) {
      notes.push(
        `agent-commands.${harness} "${line}" names no program on the PATH, perhaps a shell alias, so the profile ${harness} stays the default: ${harness} in the mode that asks nothing. Put what the alias adds into profiles.${harness} by hand.`,
      );
      continue;
    }
    profileValues[harness] = { command, args };
    profiles.push(
      `  ${harness}:`,
      `    command: ${JSON.stringify(command)}`,
      `    args: ${JSON.stringify(args)}`,
    );
    if (args.length > 0) {
      notes.push(
        `profiles.${harness} passes ${args.join(" ")} to ${command}, which a shell got before: check that its protocol mode takes them.`,
      );
    }
  }

  let lines = withoutGoneKeys(
    withoutKey(withoutKey(text.split("\n"), "agent-commands"), "focus-hook"),
  );
  if (lines.at(-1) === "") lines = lines.slice(0, -1);
  const add = (key: string, value: unknown, block: string[], what: string) => {
    if (block.length === 0) return;
    if (data[key] !== undefined) {
      if (!Bun.deepEquals(data[key], value)) {
        notes.push(`the file has ${key} already, so add ${what} by hand`);
      }
      return;
    }
    lines.push("", ...block);
  };
  add(
    "profiles",
    profileValues,
    profiles.length ? ["# From agent-commands.", "profiles:", ...profiles] : [],
    "the profiles of agent-commands",
  );
  add(
    "machines",
    machines,
    machines.length
      ? [
          "# From Herdr's machine list.",
          "machines:",
          ...machines.flatMap((m) => [
            `  - label: ${JSON.stringify(m.label)}`,
            `    ssh: ${JSON.stringify(m.ssh)}`,
            `    session: ${JSON.stringify(m.session)}`,
          ]),
        ]
      : [],
    "Herdr's machines",
  );
  const result = `${lines.join("\n")}\n`;
  try {
    parseConfig(result);
  } catch (err) {
    notes.push(`the new file fails the checks: ${(err as Error).message}`);
  }
  return { text: result, notes };
}

/**
 * The lines without the bindings of the commands that are gone, focus and
 * show-terminal, in the keys section. A binding there is one line, such as
 * `    focus: [f]`.
 */
function withoutGoneKeys(lines: string[]): string[] {
  const start = lines.findIndex((l) => l.startsWith("keys:"));
  if (start < 0) return lines;
  const end = blockEnd(lines, start);
  const gone = /^\s+(focus|show-terminal):/;
  return [
    ...lines.slice(0, start),
    ...lines.slice(start, end).filter((l) => !gone.test(l)),
    ...lines.slice(end),
  ];
}

/** The lines without the top-level key and its block. */
function withoutKey(lines: string[], key: string): string[] {
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (start < 0) return lines;
  return [...lines.slice(0, start), ...lines.slice(blockEnd(lines, start))];
}

/**
 * The end of the top-level key's block at `start`: the lines after it that
 * are blank, indented, or list items, up to the next top-level line.
 */
function blockEnd(lines: string[], start: number): number {
  let end = start + 1;
  while (end < lines.length && /^(\s|- |-$|$)/.test(lines[end] ?? "")) end++;
  return end;
}
