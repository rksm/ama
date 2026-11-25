// A fake agent whose conversation is a chain of three stints in mixed
// formats, for the browser checks of the page: the fixtures of
// src/conversation/fixtures/chain, which began in Claude Code, switched to
// Codex, and then to Pi (chain.test.ts). The fake continues the Pi session
// with the chain, as a record names it after two harness switches, so the
// dashboard reads the chain as it reads a real one.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import type { FakeSession } from "./fake-session.ts";

const FIXTURES = join(
  import.meta.dir,
  "..",
  "src",
  "conversation",
  "fixtures",
  "chain",
);
/** The markers of the switches to Codex and to Pi. */
const M2 = "hs-2a2a2a2a-0000-4000-8000-000000000002";
const M3 = "hs-3b3b3b3b-0000-4000-8000-000000000003";

/**
 * Copies the chain's transcripts into `folder`, with each text of `replace`
 * replaced, such as a model's name, and starts the fake agent `id` on them
 * in `workspace`. Returns the path of the Pi session, the newest stint's
 * transcript, which a check can append to.
 */
export async function chainAgent(
  session: FakeSession,
  options: {
    id: string;
    name: string;
    workspace: string;
    folder: string;
    replace?: [string, string][];
  },
): Promise<string> {
  const { id, name, workspace, folder } = options;
  const renamed = (text: string) =>
    (options.replace ?? []).reduce(
      (t, [from, to]) => t.replaceAll(from, to),
      text,
    );
  const files: Record<string, string> = {};
  for (const agent of ["claude", "codex", "pi"]) {
    const text = renamed(
      await readFile(join(FIXTURES, `${agent}.jsonl`), "utf8"),
    );
    files[agent] = text;
    await writeFile(join(folder, `${agent}.jsonl`), text);
  }
  const size = (text: string) => Buffer.byteLength(text);
  /** The byte offset of the first line that holds `text`. */
  const lineOf = (file: string, text: string) => {
    const at = file.indexOf(text);
    if (at < 0) throw new Error(`the fixture holds no ${text}`);
    return size(file.slice(0, file.lastIndexOf("\n", at) + 1));
  };
  const codex = files.codex ?? "";
  // The Codex rollout's last line came with a resume after the switch, so
  // its stint ends before it.
  const codexEnd = size(
    codex.slice(0, codex.lastIndexOf("\n", codex.length - 2) + 1),
  );
  const conversation = (agent: string) => ({
    source: `ama:${agent}`,
    agent,
    kind: "path",
    value: join(folder, `${agent}.jsonl`),
    configDir: "",
  });
  const stint = {
    profile: "fake",
    switchedAt: Date.parse("2026-11-25T10:20:00Z"),
  };
  await session.ama(
    ["agent", "start", "--json"],
    JSON.stringify({
      id,
      name,
      folder,
      workspace,
      profile: {
        harness: "fake",
        name: "fake",
        command: process.execPath,
        args: [FAKE_HARNESS, "--agent", "pi", "--config-dir", folder],
        env: {},
      },
      continue: {
        value: join(folder, "pi.jsonl"),
        marker: M3,
        earlier: [
          {
            ...stint,
            conversation: conversation("claude"),
            marker: null,
            start: 0,
            end: size(files.claude ?? ""),
            model: renamed("claude-opus-5-5"),
          },
          {
            ...stint,
            conversation: conversation("codex"),
            marker: M2,
            start: lineOf(codex, M2),
            end: codexEnd,
            model: renamed("gpt-6.2-sol"),
          },
        ],
      },
    }),
  );
  return join(folder, "pi.jsonl");
}
