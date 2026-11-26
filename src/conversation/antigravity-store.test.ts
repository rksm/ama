import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  antigravityBrainDir,
  antigravityDbPath,
  antigravityTranscriptPath,
  checkAntigravityRewind,
  copyAntigravityConversation,
  cutAntigravityDb,
  editAntigravityStepPayload,
  parseStepIndex,
  pbVarints,
  readVarint,
  readVarintBig,
  resolveAntigravityDataDir,
  STEP_PLANNER_RESPONSE,
  STEP_USER_INPUT,
  writeAntigravityEditedCopy,
  writeVarint,
} from "./antigravity-store.ts";
import { EditRefused } from "./edited-copy.ts";
import { parseLines } from "./read.ts";

/** Encodes a single protobuf field: varint (wire 0) or length-delimited (wire 2). */
function pbField(
  field: number,
  value: number | Uint8Array | string,
): Uint8Array {
  if (typeof value === "number") {
    const tag = writeVarint(field * 8);
    const body = writeVarint(value);
    const out = new Uint8Array(tag.length + body.length);
    out.set(tag, 0);
    out.set(body, tag.length);
    return out;
  }
  const bytes =
    typeof value === "string" ? new TextEncoder().encode(value) : value;
  const tag = writeVarint(field * 8 + 2);
  const len = writeVarint(bytes.length);
  const out = new Uint8Array(tag.length + len.length + bytes.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(bytes, tag.length + len.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Creates a minimal SQLite DB matching agy 1.5.17's schema for rewind tests. */
function makeRewindDb(
  dbPath: string,
  steps: { idx: number; type: number }[],
  gen: { idx: number; steps: number[]; packed?: boolean }[],
  exec: { idx: number; first?: number; last: number }[],
): void {
  const db = new Database(dbPath);
  db.run(
    "CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))",
  );
  db.run(
    "CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx))",
  );
  db.run(
    "CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))",
  );
  db.run(
    "CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx))",
  );
  db.run(
    "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))",
  );
  for (const s of steps) {
    db.run(
      "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)",
      [s.idx, s.type, new Uint8Array()],
    );
  }
  for (const g of gen) {
    const data =
      g.packed === false
        ? concat(...g.steps.map((s) => pbField(2, s)))
        : pbField(2, concat(...g.steps.map((s) => writeVarint(s))));
    db.run("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)", [
      g.idx,
      data,
      data.length,
    ]);
  }
  for (const e of exec) {
    const parts: Uint8Array[] = [];
    if (e.first !== undefined) parts.push(pbField(2, e.first));
    parts.push(pbField(3, e.last));
    db.run("INSERT INTO executor_metadata (idx, data) VALUES (?, ?)", [
      e.idx,
      concat(...parts),
    ]);
  }
  db.close();
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-agy-store-"));
});
afterEach(async () => {
  await rm(root, { recursive: true });
});

describe("protobuf helpers", () => {
  test("reads packed and unpacked varints and skips 10-byte signed varints", () => {
    const negOne = new Uint8Array([
      0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
    ]);
    expect(readVarintBig(negOne, 1)[1]).toBe(11);
    const packed = concat(
      negOne,
      pbField(2, concat(writeVarint(1), writeVarint(300))),
    );
    expect(pbVarints(packed, 2)).toEqual([1, 300]);
    const unpacked = concat(pbField(2, 5), pbField(3, 9), pbField(2, 12));
    expect(pbVarints(unpacked, 2)).toEqual([5, 12]);
    expect(pbVarints(unpacked, 3)).toEqual([9]);
    expect(readVarint(writeVarint(16384), 0)).toEqual([16384, 3]);
  });

  test("rejects malformed, truncated, or boundary-crossing packed varints", () => {
    expect(() => readVarint(new Uint8Array([0x80]), 0)).toThrow("malformed");
    expect(() => pbVarints(new Uint8Array([0x12, 0x05, 0x01]), 2)).toThrow(
      "truncated",
    );
    // Packed field 2 of length 1 holding 0x80 followed by another field (0x08 0x01)
    // must throw instead of reading across the packed field boundary.
    expect(() =>
      pbVarints(new Uint8Array([0x12, 0x01, 0x80, 0x08, 0x01]), 2),
    ).toThrow("malformed");
  });
});

describe("cutAntigravityDb", () => {
  test("cuts steps, gen_metadata, and executor_metadata including compaction rows", () => {
    const dbPath = join(root, "conv.db");
    // Mirrors E10 point 2: turn 1 (0,1), turn 2 (2,3), /compact (4) + CHECKPOINT (5), turn 4 (6,7).
    makeRewindDb(
      dbPath,
      [
        { idx: 0, type: STEP_USER_INPUT },
        { idx: 1, type: STEP_PLANNER_RESPONSE },
        { idx: 2, type: STEP_USER_INPUT },
        { idx: 3, type: STEP_PLANNER_RESPONSE },
        { idx: 4, type: STEP_USER_INPUT },
        { idx: 5, type: 23 },
        { idx: 6, type: STEP_USER_INPUT },
        { idx: 7, type: STEP_PLANNER_RESPONSE },
      ],
      [
        { idx: 0, steps: [1] },
        { idx: 1, steps: [3], packed: false },
        { idx: 2, steps: [7] },
      ],
      [
        { idx: 0, first: 1, last: 1 },
        { idx: 1, first: 1, last: 3 },
        { idx: 2, last: 5 }, // compaction row: f2 empty, f3 = CHECKPOINT index
        { idx: 3, first: 1, last: 7 },
      ],
    );

    checkAntigravityRewind(dbPath, 2);
    cutAntigravityDb(dbPath, 2);

    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT idx FROM steps ORDER BY idx").all()).toEqual([
      { idx: 0 },
      { idx: 1 },
    ]);
    expect(db.query("SELECT idx FROM gen_metadata ORDER BY idx").all()).toEqual(
      [{ idx: 0 }],
    );
    expect(
      db.query("SELECT idx FROM executor_metadata ORDER BY idx").all(),
    ).toEqual([{ idx: 0 }]);
    db.close();
  });

  test("cuts to step 0 leaving empty tables", () => {
    const dbPath = join(root, "zero.db");
    makeRewindDb(
      dbPath,
      [
        { idx: 0, type: STEP_USER_INPUT },
        { idx: 1, type: STEP_PLANNER_RESPONSE },
      ],
      [{ idx: 0, steps: [1] }],
      [{ idx: 0, first: 1, last: 1 }],
    );
    cutAntigravityDb(dbPath, 0);
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT idx FROM steps").all()).toEqual([]);
    expect(db.query("SELECT idx FROM gen_metadata").all()).toEqual([]);
    expect(db.query("SELECT idx FROM executor_metadata").all()).toEqual([]);
    db.close();
  });

  test("refuses non-USER_INPUT steps, missing steps, missing DB, and changed schema", () => {
    const dbPath = join(root, "bad.db");
    makeRewindDb(
      dbPath,
      [
        { idx: 0, type: STEP_USER_INPUT },
        { idx: 1, type: STEP_PLANNER_RESPONSE },
      ],
      [],
      [],
    );
    expect(() => checkAntigravityRewind(dbPath, 1)).toThrow(
      "not a user prompt",
    );
    expect(() => checkAntigravityRewind(dbPath, 9)).toThrow("no step 9");
    expect(() => checkAntigravityRewind(join(root, "none.db"), 0)).toThrow(
      "not found",
    );
    expect(() => parseStepIndex("-1")).toThrow("invalid Antigravity step");
    expect(() => parseStepIndex("abc")).toThrow("invalid Antigravity step");

    const schemaDb = join(root, "schema.db");
    const db = new Database(schemaDb);
    db.run("CREATE TABLE steps (idx integer, PRIMARY KEY (idx))");
    db.close();
    expect(() => cutAntigravityDb(schemaDb, 0)).toThrow("differs from agy");
  });

  test("resolves both per-agent data dirs and legacy antigravity-cli folders", async () => {
    const own = join(root, "ama", "agent-1");
    await mkdir(join(own, "conversations"), { recursive: true });
    await Bun.write(antigravityDbPath(own, "sess-1"), "");
    expect(resolveAntigravityDataDir(own, "sess-1")).toBe(own);

    const legacy = join(root, "legacy");
    await mkdir(join(legacy, "antigravity-cli", "conversations"), {
      recursive: true,
    });
    await Bun.write(
      antigravityDbPath(join(legacy, "antigravity-cli"), "sess-2"),
      "",
    );
    expect(resolveAntigravityDataDir(legacy, "sess-2")).toBe(
      join(legacy, "antigravity-cli"),
    );
  });
});

describe("copyAntigravityConversation", () => {
  test("copies transcript up to last newline, brain media, and SQLite via VACUUM INTO with rewritten IDs", async () => {
    const srcDir = join(root, "ama", "src-agent");
    const dstDir = join(root, "ama", "dst-agent");
    const srcId = "11111111-1111-1111-1111-111111111111";
    const dstId = "22222222-2222-2222-2222-222222222222";
    await mkdir(join(srcDir, "conversations"), { recursive: true });
    const srcDbPath = antigravityDbPath(srcDir, srcId);
    makeRewindDb(
      srcDbPath,
      [
        { idx: 0, type: STEP_USER_INPUT },
        { idx: 1, type: STEP_PLANNER_RESPONSE },
      ],
      [{ idx: 0, steps: [1] }],
      [{ idx: 0, first: 1, last: 1 }],
    );
    const srcDb = new Database(srcDbPath);
    srcDb.run("PRAGMA journal_mode = WAL");
    srcDb.run("INSERT INTO trajectory_meta VALUES ('traj-1', ?, 4, 17)", [
      srcId,
    ]);
    srcDb.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      concat(pbField(6, srcId), pbField(18, "default-cli-project")),
    ]);
    // Keep WAL open while copying to simulate an active source agent.
    const srcT = antigravityTranscriptPath(srcDir, srcId);
    await mkdir(
      join(antigravityBrainDir(srcDir, srcId), ".system_generated", "logs"),
      {
        recursive: true,
      },
    );
    await writeFile(srcT, '{"step_index":0}\n{"step_index":1}\n{"partial');
    const srcUpload = join(
      antigravityBrainDir(srcDir, srcId),
      ".user_uploaded",
    );
    await mkdir(srcUpload, { recursive: true });
    await writeFile(join(srcUpload, "pic.png"), "PNGDATA");

    try {
      copyAntigravityConversation({
        srcConfigDir: srcDir,
        srcId,
        dstDataDir: dstDir,
        dstId,
      });
    } finally {
      srcDb.close();
    }

    // Transcript dropped the trailing partial line.
    expect(
      await readFile(antigravityTranscriptPath(dstDir, dstId), "utf8"),
    ).toBe('{"step_index":0}\n{"step_index":1}\n');
    // Brain media was copied.
    expect(
      await readFile(
        join(antigravityBrainDir(dstDir, dstId), ".user_uploaded", "pic.png"),
        "utf8",
      ),
    ).toBe("PNGDATA");

    // SQLite has new cascade_id, new trajectory_id, and rewritten blob.
    const dstDb = new Database(antigravityDbPath(dstDir, dstId), {
      readonly: true,
    });
    const meta = dstDb
      .query("SELECT trajectory_id, cascade_id FROM trajectory_meta")
      .get() as { trajectory_id: string; cascade_id: string };
    expect(meta.cascade_id).toBe(dstId);
    expect(meta.trajectory_id).not.toBe("traj-1");
    const blob = dstDb
      .query("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
      .get() as { data: Uint8Array };
    expect(new TextDecoder().decode(blob.data)).toContain(dstId);
    expect(new TextDecoder().decode(blob.data)).not.toContain(srcId);
    expect(dstDb.query("SELECT idx FROM steps ORDER BY idx").all()).toEqual([
      { idx: 0 },
      { idx: 1 },
    ]);
    dstDb.close();
  });

  test("refuses copy when trajectory_meta row count or metadata blob field 6 differs from agy 1.5.17", async () => {
    const srcDir = join(root, "ama", "bad-meta");
    const dstDir = join(root, "ama", "bad-meta-dst");
    const srcId = "11111111-1111-1111-1111-111111111111";
    const dstId = "22222222-2222-2222-2222-222222222222";
    await mkdir(join(srcDir, "conversations"), { recursive: true });
    const srcDbPath = antigravityDbPath(srcDir, srcId);
    makeRewindDb(srcDbPath, [], [], []);
    const db = new Database(srcDbPath);
    db.run("INSERT INTO trajectory_meta VALUES ('t1', ?, 4, 17)", [srcId]);
    // Missing 'main' blob row.
    db.close();
    expect(() =>
      copyAntigravityConversation({
        srcConfigDir: srcDir,
        srcId,
        dstDataDir: dstDir,
        dstId,
      }),
    ).toThrow("lacks trajectory_metadata_blob 'main'");

    // Field 6 names a different ID.
    const db2 = new Database(srcDbPath);
    db2.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      pbField(6, "other-id"),
    ]);
    db2.close();
    expect(() =>
      copyAntigravityConversation({
        srcConfigDir: srcDir,
        srcId,
        dstDataDir: dstDir,
        dstId,
      }),
    ).toThrow("field 6 does not name the source");

    // Multiple trajectory_meta rows.
    const db3 = new Database(srcDbPath);
    db3.run("INSERT INTO trajectory_meta VALUES ('t2', ?, 4, 17)", [srcId]);
    db3.close();
    expect(() =>
      copyAntigravityConversation({
        srcConfigDir: srcDir,
        srcId,
        dstDataDir: dstDir,
        dstId,
      }),
    ).toThrow("2 trajectory_meta rows");
  });
});

/** Builds a CortexStep USER_INPUT payload matching agy 1.5.17. */
function userInputPayload(
  text: string,
  extraInner: Uint8Array[] = [],
): Uint8Array {
  const inner = concat(
    pbField(2, text),
    pbField(3, pbField(1, text)),
    ...extraInner,
  );
  return concat(pbField(1, STEP_USER_INPUT), pbField(4, 3), pbField(19, inner));
}

/** Builds a CortexStep PLANNER_RESPONSE payload matching agy 1.5.17. */
function plannerPayload(
  text: string,
  opts: {
    thinking?: string;
    toolCalls?: Uint8Array[];
    signature?: string;
    thinkingSignature?: Uint8Array;
    steps?: Uint8Array;
    modifiedResponse?: string;
  } = {},
): Uint8Array {
  const parts: Uint8Array[] = [pbField(1, text)];
  if (opts.thinking) parts.push(pbField(3, opts.thinking));
  if (opts.signature) parts.push(pbField(4, opts.signature));
  if (opts.toolCalls) {
    for (const tc of opts.toolCalls) parts.push(pbField(7, tc));
  }
  parts.push(pbField(8, opts.modifiedResponse ?? text));
  if (opts.thinkingSignature) parts.push(pbField(14, opts.thinkingSignature));
  if (opts.steps) parts.push(pbField(21, opts.steps));
  return concat(
    pbField(1, STEP_PLANNER_RESPONSE),
    pbField(4, 3),
    pbField(20, concat(...parts)),
  );
}

describe("editAntigravityStepPayload", () => {
  test("rewrites prompt f2 and f3.f1 while preserving media f9", () => {
    const media = pbField(9, "PNG_BYTES_AND_PATH");
    const orig = userInputPayload("old prompt", [media]);
    const edited = editAntigravityStepPayload(
      STEP_USER_INPUT,
      orig,
      "prompt",
      "old prompt",
      "a brand new longer prompt",
    );
    const decoded = new TextDecoder().decode(edited);
    expect(decoded).toContain("a brand new longer prompt");
    expect(decoded).not.toContain("old prompt");
    expect(decoded).toContain("PNG_BYTES_AND_PATH");
  });

  test("rewrites reply f1 and f8 while preserving thinking and unsigned tool calls", () => {
    const tc = concat(
      pbField(1, "call_1"),
      pbField(2, "read_file"),
      pbField(3, '{"Path":"/tmp/a"}'),
    );
    const orig = plannerPayload("Checking now.", {
      thinking: "Need to inspect file",
      toolCalls: [tc],
    });
    const edited = editAntigravityStepPayload(
      STEP_PLANNER_RESPONSE,
      orig,
      "reply",
      "Checking now.",
      "Inspecting file with ZEBRA marker.",
    );
    const decoded = new TextDecoder().decode(edited);
    expect(decoded).toContain("Inspecting file with ZEBRA marker.");
    expect(decoded).not.toContain("Checking now.");
    expect(decoded).toContain("Need to inspect file");
    expect(decoded).toContain("read_file");
  });

  test("refuses replies with signature, thinking_signature, structured steps, or signed tool calls", () => {
    expect(() =>
      editAntigravityStepPayload(
        STEP_PLANNER_RESPONSE,
        plannerPayload("hi", { signature: "sig" }),
        "reply",
        "hi",
        "bye",
      ),
    ).toThrow(EditRefused);
    expect(() =>
      editAntigravityStepPayload(
        STEP_PLANNER_RESPONSE,
        plannerPayload("hi", { thinkingSignature: new Uint8Array([1, 2, 3]) }),
        "reply",
        "hi",
        "bye",
      ),
    ).toThrow("signed thought");
    expect(() =>
      editAntigravityStepPayload(
        STEP_PLANNER_RESPONSE,
        plannerPayload("hi", { steps: pbField(1, "step") }),
        "reply",
        "hi",
        "bye",
      ),
    ).toThrow("structured steps");
    const signedCall = concat(
      pbField(1, "call_1"),
      pbField(2, "read_file"),
      pbField(6, "thought-sig"),
    );
    expect(() =>
      editAntigravityStepPayload(
        STEP_PLANNER_RESPONSE,
        plannerPayload("hi", { toolCalls: [signedCall] }),
        "reply",
        "hi",
        "bye",
      ),
    ).toThrow("tool call");
  });
});

describe("writeAntigravityEditedCopy", () => {
  test("copies conversation, edits prompt or thinking reply keeping later turns, and leaves source untouched", async () => {
    const dataDir = join(root, "ama", "edit-agent");
    const srcId = "33333333-3333-3333-3333-333333333333";
    const fixtureText = await readFile(
      join(import.meta.dir, "fixtures/antigravity/edit.jsonl"),
      "utf8",
    );
    const lines = fixtureText.trim().split("\n");
    const parsedSteps = lines.map((l) => JSON.parse(l));

    await mkdir(join(dataDir, "conversations"), { recursive: true });
    const srcDbPath = antigravityDbPath(dataDir, srcId);
    const db = new Database(srcDbPath);
    db.run(
      "CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))",
    );
    db.run(
      "CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx))",
    );
    db.run(
      "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))",
    );
    db.run("INSERT INTO trajectory_meta VALUES ('traj-src', ?, 4, 17)", [
      srcId,
    ]);
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      pbField(6, srcId),
    ]);
    for (const s of parsedSteps) {
      let type = 132;
      let payload: Uint8Array = new Uint8Array();
      if (s.type === "USER_INPUT") {
        type = STEP_USER_INPUT;
        const inner =
          String(s.content)
            .split("<USER_REQUEST>\n")[1]
            ?.split("\n</USER_REQUEST>")[0] ?? "";
        payload = userInputPayload(inner);
      } else if (s.type === "PLANNER_RESPONSE") {
        type = STEP_PLANNER_RESPONSE;
        payload = plannerPayload(String(s.content ?? ""), {
          thinking: s.thinking,
        });
      }
      db.run("INSERT INTO steps VALUES (?, ?, 3, ?)", [
        s.step_index,
        type,
        payload,
      ]);
    }
    db.close();

    const srcT = antigravityTranscriptPath(dataDir, srcId);
    await mkdir(
      join(antigravityBrainDir(dataDir, srcId), ".system_generated", "logs"),
      { recursive: true },
    );
    await writeFile(srcT, fixtureText);

    const lineOffsets: number[] = [];
    let off = 0;
    for (const l of lines) {
      lineOffsets.push(off);
      off += Buffer.byteLength(l) + 1;
    }

    // 1. Edit prompt 0 (at = 0, n = 0), keeping all later turns.
    const promptCopyId = writeAntigravityEditedCopy({
      configDir: dataDir,
      sessionId: srcId,
      at: lineOffsets[0] ?? 0,
      n: 0,
      text: "Remember the secret word TURQUOISE.",
    });
    expect(promptCopyId).not.toBe(srcId);
    expect(await readFile(srcT, "utf8")).toBe(fixtureText);
    const copiedPromptT = await readFile(
      antigravityTranscriptPath(dataDir, promptCopyId),
      "utf8",
    );
    const copiedItems = parseLines(copiedPromptT, "antigravity");
    const prompts = copiedItems.filter((i) => i.kind === "prompt");
    expect(prompts[0]?.text).toBe("Remember the secret word TURQUOISE.");
    expect(prompts).toHaveLength(3);

    const pDb = new Database(antigravityDbPath(dataDir, promptCopyId), {
      readonly: true,
    });
    const row0 = pDb
      .query("SELECT step_payload FROM steps WHERE idx = 0")
      .get() as { step_payload: Uint8Array };
    expect(new TextDecoder().decode(row0.step_payload)).toContain("TURQUOISE");
    expect(pDb.query("SELECT COUNT(*) as c FROM steps").get()).toEqual({
      c: parsedSteps.length,
    });
    pDb.close();

    // 2. Edit step 1 final reply (thinking at n=0, reply at n=1).
    const replyCopyId = writeAntigravityEditedCopy({
      configDir: dataDir,
      sessionId: srcId,
      at: lineOffsets[1] ?? 0,
      n: 1,
      text: "I picked the majestic FALCON.",
    });
    const copiedReplyT = await readFile(
      antigravityTranscriptPath(dataDir, replyCopyId),
      "utf8",
    );
    const replyItems = parseLines(copiedReplyT, "antigravity");
    expect(replyItems.find((i) => i.kind === "thinking")?.text).toContain(
      "Initial hypothesis",
    );
    expect(replyItems.find((i) => i.kind === "reply")?.text).toBe(
      "I picked the majestic FALCON.",
    );

    // 3. Refuses editing thinking (n=0 on step 1).
    expect(() =>
      writeAntigravityEditedCopy({
        configDir: dataDir,
        sessionId: srcId,
        at: lineOffsets[1] ?? 0,
        n: 0,
        text: "no",
      }),
    ).toThrow(EditRefused);
  });

  test("refuses editing an entry dropped by a rewind or hidden behind a compaction", async () => {
    const dataDir = join(root, "ama", "refuse-agent");
    const srcId = "44444444-4444-4444-4444-444444444444";
    await mkdir(join(dataDir, "conversations"), { recursive: true });
    const db = new Database(antigravityDbPath(dataDir, srcId));
    db.run(
      "CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))",
    );
    db.run(
      "CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx))",
    );
    db.run(
      "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))",
    );
    db.run("INSERT INTO trajectory_meta VALUES ('t', ?, 4, 17)", [srcId]);
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      pbField(6, srcId),
    ]);
    db.run("INSERT INTO steps VALUES (0, 14, 3, ?)", [userInputPayload("p0")]);
    db.run("INSERT INTO steps VALUES (2, 14, 3, ?)", [userInputPayload("p2b")]);
    db.close();

    const line = (
      step_index: number,
      type: string,
      content: string,
      source = "USER_EXPLICIT",
    ) =>
      `${JSON.stringify({ step_index, source, type, status: "DONE", content })}\n`;
    const l0 = line(0, "USER_INPUT", "<USER_REQUEST>\np0\n</USER_REQUEST>");
    const l2a = line(2, "USER_INPUT", "<USER_REQUEST>\np2a\n</USER_REQUEST>");
    const l2b = line(2, "USER_INPUT", "<USER_REQUEST>\np2b\n</USER_REQUEST>");
    const l3 = line(3, "CHECKPOINT", "summary", "SYSTEM");
    const srcT = antigravityTranscriptPath(dataDir, srcId);
    await mkdir(
      join(antigravityBrainDir(dataDir, srcId), ".system_generated", "logs"),
      { recursive: true },
    );
    await writeFile(srcT, l0 + l2a + l2b + l3);

    expect(() =>
      writeAntigravityEditedCopy({
        configDir: dataDir,
        sessionId: srcId,
        at: Buffer.byteLength(l0),
        n: 0,
        text: "changed",
      }),
    ).toThrow("rewind dropped");

    expect(() =>
      writeAntigravityEditedCopy({
        configDir: dataDir,
        sessionId: srcId,
        at: 0,
        n: 0,
        text: "changed",
      }),
    ).toThrow("compaction");
  });

  test("edits the first prompt after a rewind using the page's n=1 (after the leading rewind entry)", async () => {
    const dataDir = join(root, "ama", "rewound-edit");
    const srcId = "88888888-8888-8888-8888-888888888888";
    const raw = await readFile(
      join(import.meta.dir, "fixtures/antigravity/rewind.jsonl"),
      "utf8",
    );
    const lines = raw.trim().split("\n");
    // Find the second step_index === 2 line (starts the new branch after rewind).
    let off = 0;
    let secondStep2At = -1;
    let secondStep2Text = "";
    for (const l of lines) {
      const s = JSON.parse(l);
      if (s.step_index === 2 && s.type === "USER_INPUT") {
        secondStep2At = off;
        secondStep2Text =
          String(s.content)
            .split("<USER_REQUEST>\n")[1]
            ?.split("\n</USER_REQUEST>")[0] ?? "";
      }
      off += Buffer.byteLength(l) + 1;
    }
    expect(secondStep2At).toBeGreaterThan(0);

    await mkdir(join(dataDir, "conversations"), { recursive: true });
    await mkdir(
      join(antigravityBrainDir(dataDir, srcId), ".system_generated", "logs"),
      { recursive: true },
    );
    await writeFile(antigravityTranscriptPath(dataDir, srcId), raw);

    const db = new Database(antigravityDbPath(dataDir, srcId));
    db.run(
      "CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))",
    );
    db.run(
      "CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx))",
    );
    db.run(
      "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))",
    );
    db.run("INSERT INTO trajectory_meta VALUES ('t1', ?, 4, 17)", [srcId]);
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      pbField(6, srcId),
    ]);
    db.run("INSERT INTO steps VALUES (2, 14, 3, ?)", [
      userInputPayload(secondStep2Text),
    ]);
    db.close();

    // n=0 on the rewind line is the synthetic rewind entry itself -> refused.
    expect(() =>
      writeAntigravityEditedCopy({
        configDir: dataDir,
        sessionId: srcId,
        at: secondStep2At,
        n: 0,
        text: "Should refuse rewind item",
      }),
    ).toThrow(EditRefused);

    // n=1 is the prompt on the rewind line -> succeeds!
    const copyId = writeAntigravityEditedCopy({
      configDir: dataDir,
      sessionId: srcId,
      at: secondStep2At,
      n: 1,
      text: "Edited post-rewind prompt.",
    });
    const copiedT = await readFile(
      antigravityTranscriptPath(dataDir, copyId),
      "utf8",
    );
    const activePrompts = parseLines(copiedT, "antigravity").filter(
      (i) => i.kind === "prompt",
    );
    expect(activePrompts.at(-1)?.text).toBe("Edited post-rewind prompt.");
    const copyDb = new Database(antigravityDbPath(dataDir, copyId), {
      readonly: true,
    });
    const row = copyDb
      .query("SELECT step_payload FROM steps WHERE idx = 2")
      .get() as { step_payload: Uint8Array };
    expect(new TextDecoder().decode(row.step_payload)).toContain(
      "Edited post-rewind prompt.",
    );
    copyDb.close();
  });

  test("writeAntigravityEditedCopy agrees with branchReader after a torn JSON line", async () => {
    const dataDir = join(root, "ama", "edit-torn-line");
    const srcId = "11111111-1111-4111-8111-111111111198";
    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nFirst\n</USER_REQUEST>",
    });
    const tornLine = '{"step_index":2,broken';
    const line2 = JSON.stringify({
      step_index: 2,
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nSecond\n</USER_REQUEST>",
    });
    const transcript = `${line0}\n${tornLine}\n${line2}\n`;
    const line2At = Buffer.byteLength(`${line0}\n${tornLine}\n`);

    await mkdir(join(dataDir, "conversations"), { recursive: true });
    await mkdir(
      join(antigravityBrainDir(dataDir, srcId), ".system_generated", "logs"),
      { recursive: true },
    );
    await writeFile(antigravityTranscriptPath(dataDir, srcId), transcript);
    const db = new Database(antigravityDbPath(dataDir, srcId));
    db.run(
      "CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))",
    );
    db.run(
      "CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx))",
    );
    db.run(
      "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))",
    );
    db.run("INSERT INTO trajectory_meta VALUES ('t1', ?, 4, 17)", [srcId]);
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      pbField(6, srcId),
    ]);
    db.run("INSERT INTO steps VALUES (2, 14, 3, ?)", [
      userInputPayload("Second"),
    ]);
    db.close();

    // branchReader emits a rewind entry at n=0 on line2 because tornLine had step_index 2.
    const copyId = writeAntigravityEditedCopy({
      configDir: dataDir,
      sessionId: srcId,
      at: line2At,
      n: 1,
      text: "Second edited",
    });
    const copyDb = new Database(antigravityDbPath(dataDir, copyId), {
      readonly: true,
    });
    const row = copyDb
      .query("SELECT step_payload FROM steps WHERE idx = 2")
      .get() as { step_payload: Uint8Array };
    expect(new TextDecoder().decode(row.step_payload)).toContain(
      "Second edited",
    );
    copyDb.close();
  });
});
