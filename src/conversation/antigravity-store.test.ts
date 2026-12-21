import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkAntigravityRewind,
  copyAntigravityConversation,
  cutAntigravityDb,
  editAntigravityStepPayload,
  findAntigravitySession,
  readAntigravityCacheCall,
  readAntigravityCwd,
  writeAntigravityEditedCopy,
} from "./antigravity-store.ts";
import { EditRefused } from "./edited-copy.ts";
import { parseLines } from "./read.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;

const dbPathOf = (dir: string, id: string) =>
  join(dir, "conversations", `${id}.db`);
const transcriptPathOf = (dir: string, id: string) =>
  join(dir, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");

function varint(n: number): Uint8Array {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return new Uint8Array(out);
}

/** Encodes a single protobuf field: varint (wire 0) or length-delimited (wire 2). */
function pb(field: number, value: number | Uint8Array | string): Uint8Array {
  if (typeof value === "number") {
    return Buffer.concat([varint(field * 8), varint(value)]);
  }
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

function userInputPayload(text: string, extra: Uint8Array[] = []): Uint8Array {
  const inner = Buffer.concat([pb(2, text), pb(3, pb(1, text)), ...extra]);
  return Buffer.concat([pb(1, USER_INPUT), pb(4, 3), pb(19, inner)]);
}

function plannerPayload(
  text: string,
  opts: {
    thinking?: string;
    toolCalls?: Uint8Array[];
    signature?: string;
    thinkingSignature?: Uint8Array;
    steps?: Uint8Array;
  } = {},
): Uint8Array {
  const parts: Uint8Array[] = [pb(1, text)];
  if (opts.thinking) parts.push(pb(3, opts.thinking));
  if (opts.signature) parts.push(pb(4, opts.signature));
  for (const tc of opts.toolCalls ?? []) parts.push(pb(7, tc));
  parts.push(pb(8, text));
  if (opts.thinkingSignature) parts.push(pb(14, opts.thinkingSignature));
  if (opts.steps) parts.push(pb(21, opts.steps));
  return Buffer.concat([
    pb(1, PLANNER_RESPONSE),
    pb(4, 3),
    pb(20, Buffer.concat(parts)),
  ]);
}

/** Creates an agy 1.5.17 SQLite store (and optional transcript) under `dataDir`. */
async function makeStore(
  dataDir: string,
  sessionId: string,
  opts: {
    steps?: { idx: number; type: number; payload?: Uint8Array }[];
    gen?: {
      idx: number;
      steps?: number[];
      packed?: boolean;
      raw?: Uint8Array;
    }[];
    exec?: { idx: number; first?: number; last: number }[];
    metaBlob?: Uint8Array | null;
    transcript?: string;
  } = {},
): Promise<string> {
  await mkdir(join(dataDir, "conversations"), { recursive: true });
  const dbPath = dbPathOf(dataDir, sessionId);
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id));
    CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx));
    CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));
    CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx));
    CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id));
  `);
  db.run("INSERT INTO trajectory_meta VALUES ('traj-1', ?, 4, 17)", [
    sessionId,
  ]);
  if (opts.metaBlob !== null) {
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      opts.metaBlob ?? Buffer.concat([pb(6, sessionId), pb(18, "cli-project")]),
    ]);
  }
  for (const s of opts.steps ?? []) {
    db.run("INSERT INTO steps VALUES (?, ?, 3, ?)", [
      s.idx,
      s.type,
      s.payload ?? new Uint8Array(),
    ]);
  }
  for (const g of opts.gen ?? []) {
    const data =
      g.raw ??
      (g.packed === false
        ? Buffer.concat((g.steps ?? []).map((s) => pb(2, s)))
        : pb(2, Buffer.concat((g.steps ?? []).map((s) => varint(s)))));
    db.run("INSERT INTO gen_metadata VALUES (?, ?, ?)", [
      g.idx,
      data,
      data.length,
    ]);
  }
  for (const e of opts.exec ?? []) {
    const parts = [
      ...(e.first !== undefined ? [pb(2, e.first)] : []),
      pb(3, e.last),
    ];
    db.run("INSERT INTO executor_metadata VALUES (?, ?)", [
      e.idx,
      Buffer.concat(parts),
    ]);
  }
  db.close();
  if (opts.transcript !== undefined) {
    const tPath = transcriptPathOf(dataDir, sessionId);
    await mkdir(
      join(dataDir, "brain", sessionId, ".system_generated", "logs"),
      {
        recursive: true,
      },
    );
    await writeFile(tPath, opts.transcript);
  }
  return dbPath;
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-agy-store-"));
});
afterEach(async () => {
  await rm(root, { recursive: true });
});

describe("cutAntigravityDb", () => {
  test("cuts steps, gen_metadata (packed, unpacked, 10-byte signed varints), and executor_metadata including compaction rows and legacy folders", async () => {
    // Legacy `<geminiDir>/antigravity-cli` resolution + E10 point 2 layout.
    const legacyRoot = join(root, "legacy");
    const dataDir = join(legacyRoot, "antigravity-cli");
    const negOne = new Uint8Array([
      0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
    ]);
    const dbPath = await makeStore(dataDir, "conv", {
      steps: [
        { idx: 0, type: USER_INPUT },
        { idx: 1, type: PLANNER_RESPONSE },
        { idx: 2, type: USER_INPUT },
        { idx: 3, type: PLANNER_RESPONSE },
        { idx: 4, type: USER_INPUT },
        { idx: 5, type: 23 }, // CHECKPOINT
        { idx: 6, type: USER_INPUT },
        { idx: 7, type: PLANNER_RESPONSE },
      ],
      gen: [
        { idx: 0, raw: Buffer.concat([negOne, pb(2, varint(1))]) },
        { idx: 1, steps: [3], packed: false },
        { idx: 2, steps: [7] },
      ],
      exec: [
        { idx: 0, first: 1, last: 1 },
        { idx: 1, first: 1, last: 3 },
        { idx: 2, last: 5 }, // compaction row: f2 empty, f3 = CHECKPOINT index
        { idx: 3, first: 1, last: 7 },
      ],
    });

    checkAntigravityRewind(legacyRoot, "conv", "2");
    cutAntigravityDb(legacyRoot, "conv", "2");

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

    // Cutting to step 0 leaves empty tables.
    cutAntigravityDb(legacyRoot, "conv", "0");
    const db0 = new Database(dbPath, { readonly: true });
    expect(db0.query("SELECT idx FROM steps").all()).toEqual([]);
    expect(db0.query("SELECT idx FROM gen_metadata").all()).toEqual([]);
    expect(db0.query("SELECT idx FROM executor_metadata").all()).toEqual([]);
    db0.close();
  });

  test("refuses non-USER_INPUT, missing step/DB, bad index, malformed packed varints, and changed schema", async () => {
    const dir = join(root, "bad");
    await makeStore(dir, "s1", {
      steps: [
        { idx: 0, type: USER_INPUT },
        { idx: 1, type: PLANNER_RESPONSE },
      ],
    });
    expect(() => checkAntigravityRewind(dir, "s1", "1")).toThrow(
      "not a user prompt",
    );
    expect(() => checkAntigravityRewind(dir, "s1", "9")).toThrow("no step 9");
    expect(() => checkAntigravityRewind(dir, "none", "0")).toThrow("not found");
    expect(() => checkAntigravityRewind(dir, "s1", "-1")).toThrow(
      "invalid Antigravity step",
    );

    // Packed field 2 of length 1 holding 0x80 followed by another field must fail.
    await makeStore(dir, "bad-pb", {
      steps: [{ idx: 0, type: USER_INPUT }],
      gen: [{ idx: 0, raw: new Uint8Array([0x12, 0x01, 0x80, 0x08, 0x01]) }],
    });
    expect(() => checkAntigravityRewind(dir, "bad-pb", "0")).toThrow(
      "cannot read gen_metadata",
    );

    const schemaDir = join(root, "schema");
    await mkdir(join(schemaDir, "conversations"), { recursive: true });
    const db = new Database(dbPathOf(schemaDir, "s"));
    db.run("CREATE TABLE steps (idx integer, PRIMARY KEY (idx))");
    db.close();
    expect(() => cutAntigravityDb(schemaDir, "s", "0")).toThrow(
      "differs from agy",
    );
  });
});

describe("copyAntigravityConversation", () => {
  test("copies transcript up to last newline, brain media, and SQLite via VACUUM INTO while WAL is open", async () => {
    const srcDir = join(root, "ama", "src");
    const dstDir = join(root, "ama", "dst");
    const srcId = "11111111-1111-1111-1111-111111111111";
    const dstId = "22222222-2222-2222-2222-222222222222";
    const srcDbPath = await makeStore(srcDir, srcId, {
      steps: [
        { idx: 0, type: USER_INPUT },
        { idx: 1, type: PLANNER_RESPONSE },
      ],
      transcript: '{"step_index":0}\n{"step_index":1}\n{"partial',
    });
    const srcUpload = join(srcDir, "brain", srcId, ".user_uploaded");
    await mkdir(srcUpload, { recursive: true });
    await writeFile(join(srcUpload, "pic.png"), "PNGDATA");

    // Keep WAL open while copying to simulate an active source agent.
    const srcDb = new Database(srcDbPath);
    srcDb.run("PRAGMA journal_mode = WAL");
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

    expect(await readFile(transcriptPathOf(dstDir, dstId), "utf8")).toBe(
      '{"step_index":0}\n{"step_index":1}\n',
    );
    expect(
      await readFile(
        join(dstDir, "brain", dstId, ".user_uploaded", "pic.png"),
        "utf8",
      ),
    ).toBe("PNGDATA");

    const dstDb = new Database(dbPathOf(dstDir, dstId), { readonly: true });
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
    dstDb.close();
  });

  test("refuses copy when trajectory_meta row count or metadata blob field 6 differs from agy 1.5.17", async () => {
    const srcDir = join(root, "ama", "bad-meta");
    const dstDir = join(root, "ama", "bad-meta-dst");
    const srcId = "11111111-1111-1111-1111-111111111111";
    const dstId = "22222222-2222-2222-2222-222222222222";
    const srcDbPath = await makeStore(srcDir, srcId, { metaBlob: null });
    const run = () =>
      copyAntigravityConversation({
        srcConfigDir: srcDir,
        srcId,
        dstDataDir: dstDir,
        dstId,
      });
    expect(run).toThrow("lacks trajectory_metadata_blob 'main'");

    const db2 = new Database(srcDbPath);
    db2.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      pb(6, "other-id"),
    ]);
    db2.close();
    expect(run).toThrow("field 6 does not name the source");

    const db3 = new Database(srcDbPath);
    db3.run("INSERT INTO trajectory_meta VALUES ('t2', ?, 4, 17)", [srcId]);
    db3.close();
    expect(run).toThrow("2 trajectory_meta rows");
  });
});

describe("editAntigravityStepPayload", () => {
  test("rewrites prompt and reply text while preserving media, thinking, and unsigned tool calls", () => {
    const editedPrompt = editAntigravityStepPayload(
      USER_INPUT,
      userInputPayload("old prompt", [pb(9, "PNG_BYTES_AND_PATH")]),
      "prompt",
      "old prompt",
      "a brand new longer prompt",
    );
    const decodedP = new TextDecoder().decode(editedPrompt);
    expect(decodedP).toContain("a brand new longer prompt");
    expect(decodedP).not.toContain("old prompt");
    expect(decodedP).toContain("PNG_BYTES_AND_PATH");

    const tc = Buffer.concat([pb(1, "call_1"), pb(2, "read_file")]);
    const editedReply = editAntigravityStepPayload(
      PLANNER_RESPONSE,
      plannerPayload("Checking now.", {
        thinking: "Need to inspect file",
        toolCalls: [tc],
      }),
      "reply",
      "Checking now.",
      "Inspecting file with ZEBRA marker.",
    );
    const decodedR = new TextDecoder().decode(editedReply);
    expect(decodedR).toContain("Inspecting file with ZEBRA marker.");
    expect(decodedR).not.toContain("Checking now.");
    expect(decodedR).toContain("Need to inspect file");
    expect(decodedR).toContain("read_file");
  });

  test("refuses replies with signature, thinking_signature, structured steps, or signed tool calls", () => {
    const tryEdit = (opts: Parameters<typeof plannerPayload>[1]) => () =>
      editAntigravityStepPayload(
        PLANNER_RESPONSE,
        plannerPayload("hi", opts),
        "reply",
        "hi",
        "bye",
      );
    expect(tryEdit({ signature: "sig" })).toThrow(EditRefused);
    expect(tryEdit({ thinkingSignature: new Uint8Array([1, 2, 3]) })).toThrow(
      "signed thought",
    );
    expect(tryEdit({ steps: pb(1, "step") })).toThrow("structured steps");
    expect(
      tryEdit({
        toolCalls: [
          Buffer.concat([pb(1, "call_1"), pb(2, "read_file"), pb(6, "sig")]),
        ],
      }),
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
    await makeStore(dataDir, srcId, {
      transcript: fixtureText,
      steps: parsedSteps.map((s) => {
        if (s.type === "USER_INPUT") {
          const inner =
            String(s.content)
              .split("<USER_REQUEST>\n")[1]
              ?.split("\n</USER_REQUEST>")[0] ?? "";
          return {
            idx: s.step_index,
            type: USER_INPUT,
            payload: userInputPayload(inner),
          };
        }
        if (s.type === "PLANNER_RESPONSE") {
          return {
            idx: s.step_index,
            type: PLANNER_RESPONSE,
            payload: plannerPayload(String(s.content ?? ""), {
              thinking: s.thinking,
            }),
          };
        }
        return { idx: s.step_index, type: 132 };
      }),
    });

    const lineOffsets: number[] = [];
    let off = 0;
    for (const l of lines) {
      lineOffsets.push(off);
      off += Buffer.byteLength(l) + 1;
    }

    // 1. Edit prompt 0 keeping all later turns.
    const promptCopyId = writeAntigravityEditedCopy({
      configDir: dataDir,
      sessionId: srcId,
      at: lineOffsets[0] ?? 0,
      n: 0,
      text: "Remember the secret word TURQUOISE.",
    });
    expect(promptCopyId).not.toBe(srcId);
    expect(await readFile(transcriptPathOf(dataDir, srcId), "utf8")).toBe(
      fixtureText,
    );
    const prompts = parseLines(
      await readFile(transcriptPathOf(dataDir, promptCopyId), "utf8"),
      "antigravity",
    ).filter((i) => i.kind === "prompt");
    expect(prompts[0]?.text).toBe("Remember the secret word TURQUOISE.");
    expect(prompts).toHaveLength(3);
    const pDb = new Database(dbPathOf(dataDir, promptCopyId), {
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

    // 2. Edit step 1 final reply (thinking at n=0, reply at n=1) and refuse n=0.
    const replyCopyId = writeAntigravityEditedCopy({
      configDir: dataDir,
      sessionId: srcId,
      at: lineOffsets[1] ?? 0,
      n: 1,
      text: "I picked the majestic FALCON.",
    });
    const replyItems = parseLines(
      await readFile(transcriptPathOf(dataDir, replyCopyId), "utf8"),
      "antigravity",
    );
    expect(replyItems.find((i) => i.kind === "thinking")?.text).toContain(
      "Initial hypothesis",
    );
    expect(replyItems.find((i) => i.kind === "reply")?.text).toBe(
      "I picked the majestic FALCON.",
    );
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

  test("refuses rewound or pre-compaction entries and handles post-rewind n=1 shift (including after torn JSON)", async () => {
    const line = (
      step_index: number,
      type: string,
      content: string,
      source = "USER_EXPLICIT",
    ) =>
      `${JSON.stringify({ step_index, source, type, status: "DONE", content })}\n`;

    // Dropped by rewind + hidden behind compaction.
    const dir1 = join(root, "ama", "refuse");
    const id1 = "44444444-4444-4444-4444-444444444444";
    const l0 = line(0, "USER_INPUT", "<USER_REQUEST>\np0\n</USER_REQUEST>");
    const l2a = line(2, "USER_INPUT", "<USER_REQUEST>\np2a\n</USER_REQUEST>");
    const l2b = line(2, "USER_INPUT", "<USER_REQUEST>\np2b\n</USER_REQUEST>");
    const l3 = line(3, "CHECKPOINT", "summary", "SYSTEM");
    await makeStore(dir1, id1, {
      transcript: l0 + l2a + l2b + l3,
      steps: [
        { idx: 0, type: USER_INPUT, payload: userInputPayload("p0") },
        { idx: 2, type: USER_INPUT, payload: userInputPayload("p2b") },
      ],
    });
    expect(() =>
      writeAntigravityEditedCopy({
        configDir: dir1,
        sessionId: id1,
        at: Buffer.byteLength(l0),
        n: 0,
        text: "changed",
      }),
    ).toThrow("rewind dropped");
    expect(() =>
      writeAntigravityEditedCopy({
        configDir: dir1,
        sessionId: id1,
        at: 0,
        n: 0,
        text: "changed",
      }),
    ).toThrow("compaction");

    // Post-rewind line: n=0 is synthetic rewind item (refused), n=1 is prompt (succeeds),
    // including when the prior line was torn JSON whose step_index comes from its prefix.
    const dir2 = join(root, "ama", "torn");
    const id2 = "88888888-8888-8888-8888-888888888888";
    const torn = '{"step_index":2,broken\n';
    const postRewindAt = Buffer.byteLength(l0 + torn);
    await makeStore(dir2, id2, {
      transcript: l0 + torn + l2b,
      steps: [{ idx: 2, type: USER_INPUT, payload: userInputPayload("p2b") }],
    });
    expect(() =>
      writeAntigravityEditedCopy({
        configDir: dir2,
        sessionId: id2,
        at: postRewindAt,
        n: 0,
        text: "no",
      }),
    ).toThrow(EditRefused);
    const copyId = writeAntigravityEditedCopy({
      configDir: dir2,
      sessionId: id2,
      at: postRewindAt,
      n: 1,
      text: "Edited post-rewind prompt.",
    });
    const copyDb = new Database(dbPathOf(dir2, copyId), { readonly: true });
    const row = copyDb
      .query("SELECT step_payload FROM steps WHERE idx = 2")
      .get() as { step_payload: Uint8Array };
    expect(new TextDecoder().decode(row.step_payload)).toContain(
      "Edited post-rewind prompt.",
    );
    copyDb.close();
  });

  test("readAntigravityCwd decodes file:// URIs from field 7 or field 1.1 read-only", async () => {
    const dir = join(root, "cwd-check");
    const id1 = "99999999-1111-1111-1111-111111111111";
    const uri1 = "file:///tmp/proj%20with%20spaces%20&%20%27quotes%27";
    const db1 = await makeStore(dir, id1, {
      metaBlob: Buffer.concat([
        pb(1, Buffer.concat([pb(1, uri1), pb(3, "")])),
        pb(6, id1),
        pb(7, uri1),
        pb(7, "file:///tmp/other"),
      ]),
    });
    expect(readAntigravityCwd(db1)).toBe("/tmp/proj with spaces & 'quotes'");
    // Opening read-only leaves no WAL/SHM files behind.
    expect(await readdir(join(dir, "conversations"))).toEqual([`${id1}.db`]);

    // Falls back to field 1.1 when field 7 is absent.
    const id2 = "99999999-2222-2222-2222-222222222222";
    const db2 = await makeStore(dir, id2, {
      metaBlob: Buffer.concat([
        pb(1, pb(1, "file:///tmp/from-field-1")),
        pb(6, id2),
      ]),
    });
    expect(readAntigravityCwd(db2)).toBe("/tmp/from-field-1");

    // Returns null when neither field names a folder.
    const id3 = "99999999-3333-3333-3333-333333333333";
    const db3 = await makeStore(dir, id3, {
      metaBlob: Buffer.concat([pb(6, id3), pb(18, "cli-project")]),
    });
    expect(readAntigravityCwd(db3)).toBeNull();
  });

  test("findAntigravitySession searches antigravity-cli and ama/<agent> read-only", async () => {
    const gemini = join(root, "gemini-find");
    const termId = "aaaaaaaa-0000-4000-8000-000000000001";
    const agentId = "aaaaaaaa-0000-4000-8000-000000000002";
    const bothId = "aaaaaaaa-0000-4000-8000-000000000003";
    const noCwdId = "aaaaaaaa-0000-4000-8000-000000000004";

    const cliDir = join(gemini, "antigravity-cli");
    const a1Dir = join(gemini, "ama", "agent-one");
    await makeStore(cliDir, termId, {
      metaBlob: Buffer.concat([pb(6, termId), pb(7, "file:///work/term")]),
    });
    await makeStore(a1Dir, agentId, {
      metaBlob: Buffer.concat([pb(6, agentId), pb(7, "file:///work/agent")]),
    });
    const oldDb = await makeStore(cliDir, bothId, {
      metaBlob: Buffer.concat([pb(6, bothId), pb(7, "file:///work/old")]),
    });
    const newDb = await makeStore(a1Dir, bothId, {
      metaBlob: Buffer.concat([pb(6, bothId), pb(7, "file:///work/new")]),
    });
    await utimes(oldDb, 1000, 1000);
    await utimes(newDb, 2000, 2000);
    await makeStore(cliDir, noCwdId);

    expect(findAntigravitySession(gemini, termId)).toEqual({
      configDir: cliDir,
      cwd: "/work/term",
    });
    expect(findAntigravitySession(gemini, agentId)).toEqual({
      configDir: a1Dir,
      cwd: "/work/agent",
    });
    expect(findAntigravitySession(gemini, bothId)).toEqual({
      configDir: a1Dir,
      cwd: "/work/new",
    });
    expect(findAntigravitySession(gemini, "missing-id")).toBeNull();
    expect(findAntigravitySession(gemini, "../escape")).toBeNull();
    expect(() => findAntigravitySession(gemini, noCwdId)).toThrow(
      "names no folder",
    );
  });

  test("readAntigravityCacheCall reads appended PLANNER_RESPONSE lines incrementally", async () => {
    const id = "cache-session-1";
    const tPath = transcriptPathOf(root, id);

    // Absent transcript: no error, offset unchanged.
    expect(readAntigravityCacheCall(root, id, 0)).toEqual({
      offset: 0,
      call: null,
    });

    await mkdir(join(root, "brain", id, ".system_generated", "logs"), {
      recursive: true,
    });
    const user = `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "héllo 🌍" })}\n`;
    const first = `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "café", model: "gemini-3.8-flash-low", input_tokens: 1200, cache_read_tokens: 0, output_tokens: 20 })}\n`;
    const second = `${JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "done", model: "gemini-4-neon-xhigh", input_tokens: 400, cache_read_tokens: 1200, output_tokens: 15 })}\n`;
    const partial = JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-3.8-flash-low",
      input_tokens: 300,
      cache_read_tokens: 1600,
      output_tokens: 10,
    });

    // Multiple lines + trailing incomplete line without newline: newest complete
    // PLANNER_RESPONSE wins, and offset stops before the incomplete tail.
    await writeFile(tPath, `${user}${first}${second}${partial}`);
    const r1 = readAntigravityCacheCall(root, id, 0);
    expect(r1).toEqual({
      offset: Buffer.byteLength(`${user}${first}${second}`),
      call: { prompt: 1600, read: 1200, life: 3600 },
    });

    // No new newline yet: returns null and keeps offset at the incomplete line.
    expect(readAntigravityCacheCall(root, id, r1.offset)).toEqual({
      offset: r1.offset,
      call: null,
    });

    // Completing the line + adding a CANCELED step (no token fields): still picks
    // up the completed line and advances past both.
    const canceled = `${JSON.stringify({ step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "CANCELED" })}\n`;
    await writeFile(tPath, `${user}${first}${second}${partial}\n${canceled}`);
    const r2 = readAntigravityCacheCall(root, id, r1.offset);
    expect(r2).toEqual({
      offset: Buffer.byteLength(
        `${user}${first}${second}${partial}\n${canceled}`,
      ),
      call: { prompt: 1900, read: 1600, life: null },
    });

    // At EOF: returns null without re-emitting.
    expect(readAntigravityCacheCall(root, id, r2.offset)).toEqual({
      offset: r2.offset,
      call: null,
    });
  });
});
