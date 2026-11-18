import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EditRefused, replaceText, writeEditedCopy } from "./edited-copy.ts";
import { type Agent, parseLines } from "./read.ts";

// The fixtures hold lines of the live tests in docs/edit-block.org.
const fixture = (format: string) =>
  readFile(join(import.meta.dir, "fixtures", format, "edit.jsonl"), "utf8");

let home: string;
// Stands in for ["ssh", …, "host"]: a machine whose home is `home`.
let machine: string[];

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  machine = ["env", `HOME=${home}`];
});
afterAll(() => rm(home, { recursive: true }));

/** The byte offset of each line. */
function offsets(text: string): number[] {
  const at: number[] = [];
  let offset = 0;
  for (const line of text.split("\n").slice(0, -1)) {
    at.push(offset);
    offset += Buffer.byteLength(line) + 1;
  }
  return at;
}

/** Writes the fixture to `path` under the fake home, and returns its text. */
async function place(format: string, path: string): Promise<string> {
  const text = await fixture(format);
  const file = join(home, path);
  await mkdir(dirname(file), { recursive: true });
  await Bun.write(file, text);
  return text;
}

/** The prompts and replies of a copy, as the page parses them. */
function said(text: string, format: string): string[] {
  return parseLines(text, format).flatMap((item) =>
    item.kind === "prompt" || item.kind === "reply" ? [item.text] : [],
  );
}

/** Codex rollout lines of a thread: its session_meta, an item_completed item, and a response_item message. */
function codexLines(thread: string) {
  const meta = (extra: object) =>
    JSON.stringify({
      timestamp: "2026-11-16T10:00:00.000Z",
      type: "session_meta",
      payload: { session_id: thread, id: thread, ...extra },
    });
  const item = (turn: string, kind: string, id: string, said: string) =>
    JSON.stringify({
      timestamp: "2026-11-16T10:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: thread,
        turn_id: turn,
        item: { type: kind, id, content: [{ type: "text", text: said }] },
      },
    });
  const model = (turn: string, role: string, id: string, said: string) =>
    JSON.stringify({
      timestamp: "2026-11-16T10:00:01.000Z",
      type: "response_item",
      payload: {
        type: "message",
        id,
        role,
        content: [
          {
            type: `${role === "user" ? "input" : "output"}_text`,
            text: said,
          },
        ],
        internal_chat_message_metadata_passthrough: { turn_id: turn },
      },
    });
  return { meta, item, model };
}

describe("replaceText", () => {
  test("replaces the message's one text that equals the entry's, as a string or a block", () => {
    expect(
      replaceText('{"message":{"content":" Hi there\\n"}}', "Hi there", "Yo"),
    ).toBe('{"message":{"content":"Yo"}}');
    expect(
      replaceText(
        '{"payload":{"content":[{"type":"input_text","text":"a b"},{"type":"input_image","image_url":"a b"}]}}',
        "a b",
        "c",
      ),
    ).toBe(
      '{"payload":{"content":[{"type":"input_text","text":"c"},{"type":"input_image","image_url":"a b"}]}}',
    );
  });

  test("leaves tool calls and the message's other texts alone", () => {
    // A Pi line: two text blocks and a write call, as one message.
    const line = JSON.stringify({
      message: {
        content: [
          { type: "text", text: "OK" },
          { type: "text", text: "OK later" },
          { type: "toolCall", arguments: { path: "a", content: "OK" } },
        ],
      },
    });
    expect(JSON.parse(replaceText(line, "OK", "NEW") ?? "{}").message).toEqual({
      content: [
        { type: "text", text: "NEW" },
        { type: "text", text: "OK later" },
        { type: "toolCall", arguments: { path: "a", content: "OK" } },
      ],
    });
  });

  test("refuses a text that is only part of one, that two hold, or that is empty", () => {
    const pasted = '{"message":{"content":"<pasted>Hi</pasted>"}}';
    expect(replaceText(pasted, "Hi", "Yo")).toBeNull();
    const twice =
      '{"message":{"content":[{"type":"text","text":"Hi"},{"type":"text","text":"Hi"}]}}';
    expect(replaceText(twice, "Hi", "Yo")).toBeNull();
    expect(replaceText('{"message":{"content":""}}', "", "Yo")).toBeNull();
  });

  test("refuses a prompt whose system reminder holds its text more than once", () => {
    const line =
      '{"attachment":{"prompt":"use"},"rendered":[{"content":"The user sent: use"}]}';
    expect(replaceText(line, "use", "NEW")).toBeNull();
  });

  test("keeps a $ in the new text", () => {
    const line =
      '{"attachment":{"prompt":"old"},"rendered":[{"content":"<r>old</r>"}]}';
    expect(replaceText(line, "old", "kill $$ $& $'")).toBe(
      '{"attachment":{"prompt":"kill $$ $& $\'"},"rendered":[{"content":"<r>kill $$ $& $\'</r>"}]}',
    );
  });

  test("drops the signature of a changed text block", () => {
    expect(
      replaceText(
        '{"message":{"content":[{"type":"text","text":"old","textSignature":"x"}]}}',
        "old",
        "new",
      ),
    ).toBe('{"message":{"content":[{"type":"text","text":"new"}]}}');
  });

  test("a prompt that Claude got during a turn changes for the page and the model", async () => {
    const line = (await fixture("claude")).split("\n")[2] ?? "";
    const edited = replaceText(
      line,
      "By the way, my dog is called REX.",
      "My cat is called TOM.",
    );
    const json = JSON.parse(edited ?? "{}");
    expect(json.attachment.prompt).toBe("My cat is called TOM.");
    expect(json.rendered[0].content).toContain("My cat is called TOM.");
    expect(json.rendered[0].content).not.toContain("REX");
  });
});

describe("writeEditedCopy", () => {
  test("Claude: a copy in the same folder, with its file history", async () => {
    const old = "bfa9e999-fa57-4377-b535-8ea04c945b40";
    const text = await place("claude", `.claude/projects/-work/${old}.jsonl`);
    await mkdir(join(home, ".claude/file-history", old), { recursive: true });
    await Bun.write(join(home, ".claude/file-history", old, "a@v1"), "a");
    const agent: Agent = {
      agent_session: { agent: "claude", kind: "id", value: old },
    };
    const [, reply = 0] = offsets(text);
    const id = await writeEditedCopy(agent, machine, {
      at: reply,
      n: 0,
      text: "Your favourite color is PERIWINKLE.",
    });
    const copy = await readFile(
      join(home, ".claude/projects/-work", `${id}.jsonl`),
      "utf8",
    );
    expect(said(copy, "claude")).toEqual([
      "My favourite color is green. Reply with one short sentence that names my favourite color and a fruit of that color.",
      "Your favourite color is PERIWINKLE.",
      "By the way, my dog is called REX.",
    ]);
    // The transcript itself stays as it was.
    expect(
      await readFile(
        join(home, ".claude/projects/-work", `${old}.jsonl`),
        "utf8",
      ),
    ).toBe(text);
    expect(await readdir(join(home, ".claude/file-history", id))).toEqual([
      "a@v1",
    ]);
  });

  test("a runner's agent: the copy and its file history stay in the profile's config folder", async () => {
    const old = "bfa9e999-fa57-4377-b535-8ea04c945b41";
    const thread = "01a1e91c-c376-7311-be13-8e6fd840d589";
    await place("claude", `claude-work/projects/-work/${old}.jsonl`);
    await mkdir(join(home, "claude-work/file-history", old), {
      recursive: true,
    });
    await Bun.write(join(home, "claude-work/file-history", old, "b@v1"), "b");
    const claude = await writeEditedCopy(
      {
        agent_session: {
          agent: "claude",
          kind: "id",
          value: old,
          configDir: join(home, "claude-work"),
        },
      },
      machine,
      { at: 0, n: 0, text: "My favourite color is red." },
    );
    expect(
      await readdir(join(home, "claude-work/file-history", claude)),
    ).toEqual(["b@v1"]);
    const codexText = await place(
      "codex",
      `codex-work/sessions/2026/11/17/rollout-2026-11-17T10-45-37-${thread}.jsonl`,
    );
    const codex = await writeEditedCopy(
      {
        agent_session: {
          agent: "codex",
          kind: "id",
          value: thread,
          configDir: join(home, "codex-work"),
        },
      },
      machine,
      { at: offsets(codexText)[2] ?? 0, n: 0, text: "Say PEAR." },
    );
    const copies = await Array.fromAsync(
      new Bun.Glob(`**/rollout-*-${codex}.jsonl`).scan(
        join(home, "codex-work/sessions"),
      ),
    );
    expect(copies).toHaveLength(1);
  });

  test("Codex: both lines of a prompt change, and the copy is a thread of its own", async () => {
    const thread = "01a1e91c-c376-7311-be13-8e6fd840d588";
    const text = await place(
      "codex",
      `.codex/sessions/2026/11/17/rollout-2026-11-17T10-45-37-${thread}.jsonl`,
    );
    const agent: Agent = {
      agent_session: { agent: "codex", kind: "id", value: thread },
    };
    // The page shows the item_completed line, the third.
    const at = offsets(text)[2] ?? 0;
    const id = await writeEditedCopy(agent, machine, {
      at,
      n: 0,
      text: "Remember the code word PLUM.",
    });
    expect(id).not.toBe(thread);
    const folder = join(home, ".codex/sessions");
    const files = await Array.fromAsync(
      new Bun.Glob(`**/rollout-*-${id}.jsonl`).scan(folder),
    );
    expect(files).toHaveLength(1);
    const copy = await readFile(join(folder, files[0] ?? ""), "utf8");
    expect(copy).not.toContain(thread);
    expect(copy).not.toContain("APPLE. Reply");
    expect(copy.split("\n")).toHaveLength(text.split("\n").length);
    expect(said(copy, "codex")[0]).toBe("Remember the code word PLUM.");
    // The model's own copy of the prompt.
    const model = copy
      .split("\n")
      .map((line) => (line ? JSON.parse(line) : {}))
      .find((l) => l.type === "response_item" && l.payload.role === "user");
    expect(model.payload.content[0].text).toBe("Remember the code word PLUM.");
  });

  test("Codex: a chain becomes one file without the part that a rewind dropped", async () => {
    const thread = "01a1e91c-0000-7000-8000-000000000001";
    const day = join(home, ".codex/sessions/2026/11/16");
    await mkdir(day, { recursive: true });
    const { meta, item, model } = codexLines(thread);
    const base = [
      meta({}),
      model("t1", "user", "u1", "First."),
      item("t1", "UserMessage", "i1", "First."),
      item("t1", "AgentMessage", "m1", "One."),
      model("t1", "assistant", "m1", "One."),
    ];
    const kept = `${base.join("\n")}\n`;
    const dropped = [
      model("t2", "user", "u2", "Dropped."),
      item("t2", "UserMessage", "i2", "Dropped."),
    ];
    await Bun.write(
      join(day, `rollout-2026-11-16T10-00-00-${thread}.jsonl`),
      `${kept}${dropped.join("\n")}\n`,
    );
    const later = [
      meta({
        history_base: {
          thread_id: thread,
          end_byte_offset: Buffer.byteLength(kept),
        },
      }),
      model("t3", "user", "u3", "Third."),
      item("t3", "UserMessage", "i3", "Third."),
    ];
    await Bun.write(
      join(
        day,
        `rollout-2026-11-16T10-05-00-${thread}_01a1e91c-0000-7000-8000-000000000002.jsonl`,
      ),
      `${later.join("\n")}\n`,
    );
    const agent: Agent = {
      agent_session: { agent: "codex", kind: "id", value: thread },
    };
    // The reply, in the base file.
    const id = await writeEditedCopy(agent, machine, {
      at: offsets(kept)[3] ?? 0,
      n: 0,
      text: "Uno.",
    });
    const folder = join(home, ".codex/sessions");
    const [file = ""] = await Array.fromAsync(
      new Bun.Glob(`**/rollout-*-${id}.jsonl`).scan(folder),
    );
    const copy = await readFile(join(folder, file), "utf8");
    const lines = copy
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual([
      "session_meta",
      "response_item",
      "event_msg",
      "event_msg",
      "response_item",
      "response_item",
      "event_msg",
    ]);
    expect(lines[0].payload.id).toBe(id);
    expect(lines[4].payload.content[0].text).toBe("Uno.");
    expect(said(copy, "codex")).toEqual(["First.", "Uno.", "Third."]);
  });

  test("Pi: a copy next to the file, with a header of its own", async () => {
    const path = join(
      home,
      ".pi/agent/sessions/--work--/2026-11-17T10-48-05-277Z_01a1e91e.jsonl",
    );
    const text = await place("pi", path.slice(home.length + 1));
    const agent: Agent = {
      agent_session: { agent: "pi", kind: "path", value: path },
    };
    const [, prompt = 0] = offsets(text);
    const copyPath = await writeEditedCopy(agent, machine, {
      at: prompt,
      n: 0,
      text: "My favorite color is PERIWINKLE.",
    });
    expect(dirname(copyPath)).toBe(dirname(path));
    const copy = await readFile(copyPath, "utf8");
    const header = JSON.parse(copy.split("\n")[0] ?? "");
    expect(copyPath).toEndWith(`_${header.id}.jsonl`);
    expect(header.parentSession).toBe(path);
    expect(said(copy, "pi")[0]).toBe("My favorite color is PERIWINKLE.");
    expect(await readFile(path, "utf8")).toBe(text);
  });

  test("refuses a line that holds no prompt or reply", async () => {
    const old = "bfa9e999-fa57-4377-b535-8ea04c945b41";
    await place("claude", `.claude/projects/-other/${old}.jsonl`);
    const agent: Agent = {
      agent_session: { agent: "claude", kind: "id", value: old },
    };
    await expect(
      writeEditedCopy(agent, machine, { at: 0, n: 3, text: "x" }),
    ).rejects.toBeInstanceOf(EditRefused);
  });

  test("Codex: a prompt's edit leaves Codex's own user messages of the turn alone", async () => {
    const thread = "01a1e91c-0000-7000-8000-000000000003";
    const { meta, item, model } = codexLines(thread);
    const lines = [
      meta({}),
      model("t1", "user", "a1", "Run just test. Never skip just test."),
      model("t1", "user", "u1", "just test"),
      item("t1", "UserMessage", "i1", "just test"),
      model("t1", "user", "u2", `Keep ${thread}`),
    ];
    const text = `${lines.join("\n")}\n`;
    await mkdir(join(home, ".codex/sessions/2026/11/15"), { recursive: true });
    await Bun.write(
      join(
        home,
        `.codex/sessions/2026/11/15/rollout-2026-11-15T10-00-00-${thread}.jsonl`,
      ),
      text,
    );
    const agent: Agent = {
      agent_session: { agent: "codex", kind: "id", value: thread },
    };
    const id = await writeEditedCopy(agent, machine, {
      at: offsets(text)[3] ?? 0,
      n: 0,
      text: "just check",
    });
    const folder = join(home, ".codex/sessions");
    const [file = ""] = await Array.fromAsync(
      new Bun.Glob(`**/rollout-*-${id}.jsonl`).scan(folder),
    );
    const copy = (await readFile(join(folder, file), "utf8"))
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l).payload);
    expect(copy[1].content[0].text).toBe(
      "Run just test. Never skip just test.",
    );
    expect(copy[2].content[0].text).toBe("just check");
    expect(copy[3].item.content[0].text).toBe("just check");
    // The thread ID changes in the ID fields, not in the text.
    expect(copy[0].id).toBe(id);
    expect(copy[4].content[0].text).toBe(`Keep ${thread}`);
  });

  test("Codex: refuses a prompt that the turn holds twice, as after a steer", async () => {
    const thread = "01a1e91c-0000-7000-8000-000000000004";
    const { meta, item, model } = codexLines(thread);
    const lines = [
      meta({}),
      model("t1", "user", "u1", "go on"),
      item("t1", "UserMessage", "i1", "go on"),
      model("t1", "user", "u2", "go on"),
      item("t1", "UserMessage", "i2", "go on"),
    ];
    const text = `${lines.join("\n")}\n`;
    await mkdir(join(home, ".codex/sessions/2026/11/14"), { recursive: true });
    await Bun.write(
      join(
        home,
        `.codex/sessions/2026/11/14/rollout-2026-11-14T10-00-00-${thread}.jsonl`,
      ),
      text,
    );
    const agent: Agent = {
      agent_session: { agent: "codex", kind: "id", value: thread },
    };
    await expect(
      writeEditedCopy(agent, machine, {
        at: offsets(text)[2] ?? 0,
        n: 0,
        text: "STOP",
      }),
    ).rejects.toBeInstanceOf(EditRefused);
  });

  test("a failed write leaves no copy and no part file behind", async () => {
    const old = "bfa9e999-fa57-4377-b535-8ea04c945b42";
    const folder = join(home, ".claude/projects/-locked");
    const text = await place("claude", `.claude/projects/-locked/${old}.jsonl`);
    await chmod(folder, 0o555);
    try {
      const agent: Agent = {
        agent_session: { agent: "claude", kind: "id", value: old },
      };
      await expect(
        writeEditedCopy(agent, machine, {
          at: offsets(text)[1] ?? 0,
          n: 0,
          text: "x",
        }),
      ).rejects.toThrow("copying the transcript failed");
      expect(await readdir(folder)).toEqual([`${old}.jsonl`]);
    } finally {
      await chmod(folder, 0o755);
    }
  });
});
