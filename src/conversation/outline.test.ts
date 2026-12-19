import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromLine } from "../view/agent-messages.ts";
import { promptLine } from "../view/prompt.ts";
import type { Entry } from "./entries.ts";
import { readOutline } from "./outline.ts";
import { type Agent, LINE_BYTES, newestPage, olderPage } from "./read.ts";

const FIXTURES = join(import.meta.dir, "fixtures");

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-outline-test-"));
});
afterAll(() => rm(dir, { recursive: true }));

/** Every entry of the agent's pages, oldest first, each once. */
async function pageEntries(agent: Agent): Promise<Entry[]> {
  const entries = new Map<string, Entry>();
  let page = await newestPage(agent, null);
  while (page) {
    for (const e of page.entries) entries.set(`${e.at} ${e.n}`, e);
    page =
      page.before === null ? null : await olderPage(agent, null, page.before);
  }
  return [...entries.values()].sort((a, b) => a.at - b.at || a.n - b.n);
}

test("the outline lists the prompts of the pages, at their places, for every harness", async () => {
  let prompts = 0;
  for (const format of ["claude", "codex", "pi", "grok", "antigravity"]) {
    for (const name of readdirSync(join(FIXTURES, format))) {
      // A fork's transcript reads only as a subagent's (see below).
      if (name === "fork.jsonl") continue;
      const value = join(FIXTURES, format, name);
      const agent = { conversation: { agent: format, kind: "path", value } };
      const entries = await pageEntries(agent);
      // The outline knows no rewinds: on the page, a rewind's entry comes
      // before the prompt of its line.
      const rewinds = new Set(
        entries.flatMap((e) => (e.kind === "rewind" ? [e.at] : [])),
      );
      const expected = entries.flatMap((e) =>
        e.kind === "prompt"
          ? [
              {
                at: e.at,
                n: e.n - (rewinds.has(e.at) ? 1 : 0),
                ...promptLine(e.text),
                time: e.time,
              },
            ]
          : [],
      );
      const outline = await readOutline(agent, null);
      expect([name, outline?.prompts]).toEqual([name, expected]);
      expect(outline?.end).toBe(Bun.file(value).size);
      prompts += expected.length;
    }
  }
  expect(prompts).toBeGreaterThan(40);
});

const claudeLine = (uuid: string, content: unknown, more = {}) =>
  `${JSON.stringify({ parentUuid: null, type: "user", message: { role: "user", content }, uuid, timestamp: "2026-12-18T10:00:00.000Z", ...more })}\n`;

test("a Claude outline names whose each prompt is, and lists a prompt above 1 MB as large", async () => {
  const value = join(dir, "claude.jsonl");
  const message = `${fromLine({ agent: "quiet-otter-k7m2x", at: 0 }, 0)}\nThe tests pass.\nMore.`;
  const lines = [
    claudeLine("u1", "  Fix the build.\nIt fails on main.  "),
    // A tool's result is a user line too, also one that quotes a prompt's fields.
    claudeLine("u2", [
      { type: "tool_result", tool_use_id: "t1", content: '"type":"user"' },
    ]),
    claudeLine("u3", message),
    // A prompt that Claude took in during a turn.
    `${JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "Also run the linter." }, uuid: "u4", timestamp: "2026-12-18T10:02:00.000Z" })}\n`,
    // A prompt with an image above 1 MB arrives cut.
    claudeLine("u5", [
      { type: "text", text: "See the picture." },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: "A".repeat(LINE_BYTES + 10),
        },
      },
    ]),
    claudeLine("u6", `x${"y".repeat(300)}`),
  ];
  await writeFile(value, lines.join(""));
  const at = (i: number) =>
    lines.slice(0, i).reduce((sum, line) => sum + Buffer.byteLength(line), 0);
  const time = "2026-12-18T10:00:00.000Z";
  const outline = await readOutline(
    { conversation: { agent: "claude", kind: "path", value } },
    null,
  );
  expect(outline).toEqual({
    prompts: [
      { at: 0, n: 0, who: "you", text: "Fix the build.", time },
      {
        at: at(2),
        n: 0,
        who: "agent",
        text: "quiet-otter-k7m2x: The tests pass.",
        time,
      },
      {
        at: at(3),
        n: 0,
        who: "you",
        text: "Also run the linter.",
        time: "2026-12-18T10:02:00.000Z",
      },
      { at: at(4), n: 0, who: "you", text: "(large prompt)", time: null },
      { at: at(5), n: 0, who: "you", text: `x${"y".repeat(158)}…`, time },
    ],
    end: at(6),
  });
});

/** The outline's prompts as the subagent's newest page shows them. */
async function expectPagePrompts(agent: Agent, ssh: string[] | null) {
  const page = await newestPage(agent, ssh);
  const prompts = (page?.entries ?? []).filter((e) => e.kind === "prompt");
  expect(prompts.length).toBeGreaterThan(0);
  expect((await readOutline(agent, ssh))?.prompts).toEqual(
    prompts.map((e) => ({
      at: e.at,
      n: e.n,
      ...promptLine(e.text),
      time: e.time,
    })),
  );
}

test("a subagent's outline reads its own part whole", async () => {
  // A Codex child's task is a message from its parent (see read.test.ts).
  await expectPagePrompts(
    {
      conversation: {
        agent: "codex",
        kind: "id",
        value: "66666666-6666-4666-8666-666666666666",
      },
      subagent: "77777777-7777-4777-8777-777777777777",
    },
    ["env", `HOME=${join(FIXTURES, "home")}`],
  );
  // A Claude fork's first prompt shares its line with a tool's result.
  const value = join(dir, "parent.jsonl");
  const fork = join(dir, "parent", "subagents", "agent-f1");
  await mkdir(join(dir, "parent", "subagents"), { recursive: true });
  await writeFile(value, claudeLine("u1", "Fork a review."));
  await cp(join(FIXTURES, "claude", "fork.jsonl"), `${fork}.jsonl`);
  await writeFile(`${fork}.meta.json`, JSON.stringify({ isFork: true }));
  await expectPagePrompts(
    { conversation: { agent: "claude", kind: "path", value }, subagent: "f1" },
    null,
  );
});

test("without a transcript, there is no outline", async () => {
  const value = join(dir, "none.jsonl");
  const agent = { conversation: { agent: "claude", kind: "path", value } };
  expect(await readOutline(agent, null)).toBeNull();
  await writeFile(value, "");
  expect(await readOutline(agent, null)).toEqual({ prompts: [], end: 0 });
});
