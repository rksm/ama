// Fake profiles whose conversations are Claude Code transcripts, for the
// tests of a harness switch: the runner reads the old conversation from its
// transcript, and the fake writes the history as one (fake.ts).

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { claudeLines } from "../../conversation/claude-writer.ts";
import { FAKE_HARNESS } from "../fake.ts";
import type { Profile } from "../record.ts";

/** The fake profile `name`, with a config folder of its own in `root`. */
export function claudeFake(root: string, name: string): Profile {
  return {
    name,
    command: process.execPath,
    args: [FAKE_HARNESS, "--agent", "claude", "--config-dir", join(root, name)],
    env: {},
  };
}

/**
 * Writes a Claude Code transcript with a prompt and its reply into the
 * config folder of the fake profile `name`, and returns its path.
 */
export async function claudeTranscript(
  root: string,
  name: string,
  sessionId: string,
): Promise<string> {
  const folder = join(root, name, "projects", "folder");
  await mkdir(folder, { recursive: true });
  const time = "2026-11-25T10:00:00.000Z";
  const item = { harness: "claude", model: "opus", time };
  const lines = claudeLines({
    items: [
      { ...item, kind: "prompt", text: "Name a color.", images: [] },
      { ...item, kind: "reply", text: "Teal.", final: true },
    ],
    marker: "",
    sessionId,
    cwd: folder,
    time,
  });
  // Without the marker, which ends a written history.
  const file = join(folder, `${sessionId}.jsonl`);
  await writeFile(
    file,
    lines
      .slice(0, -1)
      .map((line) => `${line}\n`)
      .join(""),
  );
  return file;
}
