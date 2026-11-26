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
  parseStepIndex,
  pbReplaceExactString,
  pbVarints,
  readVarint,
  readVarintBig,
  resolveAntigravityDataDir,
  STEP_PLANNER_RESPONSE,
  STEP_USER_INPUT,
  writeVarint,
} from "./antigravity-store.ts";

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

  test("rejects malformed or truncated varints", () => {
    expect(() => readVarint(new Uint8Array([0x80]), 0)).toThrow("malformed");
    expect(() => pbVarints(new Uint8Array([0x12, 0x05, 0x01]), 2)).toThrow(
      "truncated",
    );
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

  test("pbReplaceExactString rewrites nested strings of different lengths", () => {
    const inner = pbField(1, "old");
    const outer = concat(pbField(2, "old"), pbField(3, inner));
    const replaced = pbReplaceExactString(outer, "old", "much-longer-text");
    expect(replaced.count).toBe(2);
    expect(new TextDecoder().decode(replaced.out)).toContain(
      "much-longer-text",
    );
    expect(new TextDecoder().decode(replaced.out)).not.toContain("old");
  });
});
