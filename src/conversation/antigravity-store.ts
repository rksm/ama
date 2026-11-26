// Antigravity's on-disk conversation store: SQLite database, protobuf payloads,
// and brain-folder transcript. Shared by rewind, fork, and edit so every path
// uses the same schema checks, protobuf wire helpers, and file layout.
//
// Checked against Antigravity CLI 1.5.17 (docs/antigravity/E10.org).

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

/** SQLite step_type values observed in agy 1.5.17 (docs/antigravity/E10.org). */
export const STEP_USER_INPUT = 14;
export const STEP_PLANNER_RESPONSE = 15;

/** Allowed session IDs for path construction (UUIDs and test IDs, no separators). */
const SESSION_ID = /^[A-Za-z0-9_-]+$/;

/** Validates an Antigravity session ID before using it in a file path. */
export function assertSessionId(sessionId: string): void {
  if (!SESSION_ID.test(sessionId)) {
    throw new Error(`invalid Antigravity session ID: ${sessionId}`);
  }
}

/**
 * Resolves the data folder that holds `conversations/<sessionId>.db` from the
 * conversation's `configDir`. Modern ama agents keep their own data folder
 * (`<geminiDir>/ama/<agentId>`), while older records name `<geminiDir>` itself
 * whose default data folder is `<geminiDir>/antigravity-cli`.
 */
export function resolveAntigravityDataDir(
  configDir: string,
  sessionId: string,
): string {
  assertSessionId(sessionId);
  if (existsSync(antigravityDbPath(configDir, sessionId))) return configDir;
  const legacy = join(configDir, "antigravity-cli");
  if (existsSync(antigravityDbPath(legacy, sessionId))) return legacy;
  return configDir;
}

/** Path to a conversation's SQLite file inside its Antigravity data folder. */
export function antigravityDbPath(dataDir: string, sessionId: string): string {
  assertSessionId(sessionId);
  return join(dataDir, "conversations", `${sessionId}.db`);
}

/** Path to a conversation's brain folder inside its Antigravity data folder. */
export function antigravityBrainDir(
  dataDir: string,
  sessionId: string,
): string {
  assertSessionId(sessionId);
  return join(dataDir, "brain", sessionId);
}

/** Path to a conversation's `transcript_full.jsonl` inside its data folder. */
export function antigravityTranscriptPath(
  dataDir: string,
  sessionId: string,
): string {
  return join(
    antigravityBrainDir(dataDir, sessionId),
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
}

/** Size in bytes of the conversation's transcript file, or 0 if it does not exist yet. */
export function antigravityTranscriptBytes(
  dataDir: string,
  sessionId: string,
): number {
  const path = antigravityTranscriptPath(dataDir, sessionId);
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Parses an Antigravity prompt ID (a non-negative step index string) or throws. */
export function parseStepIndex(promptId: string): number {
  if (!/^\d+$/.test(promptId)) {
    throw new Error(`invalid Antigravity step index: ${promptId}`);
  }
  const n = Number(promptId);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`invalid Antigravity step index: ${promptId}`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire-format helpers

/**
 * Reads an unsigned protobuf varint starting at `pos`. Returns `[value, nextPos]`
 * as a BigInt so 64-bit signed values (10-byte varints such as -1) advance
 * cleanly without precision loss.
 */
export function readVarintBig(buf: Uint8Array, pos: number): [bigint, number] {
  let val = 0n;
  let shift = 0n;
  let i = pos;
  while (i < buf.length && shift < 70n) {
    const b = buf[i++] as number;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, i];
    shift += 7n;
  }
  throw new Error("malformed protobuf varint");
}

/** Reads a varint that must fit in a non-negative safe JS integer (tag, length, step index). */
export function readVarint(buf: Uint8Array, pos: number): [number, number] {
  const [big, next] = readVarintBig(buf, pos);
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("protobuf varint out of range");
  }
  return [Number(big), next];
}

/** Encodes a non-negative safe integer as a protobuf varint. */
export function writeVarint(val: number): Uint8Array {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error(`invalid protobuf varint value: ${val}`);
  }
  const out: number[] = [];
  let n = val;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return new Uint8Array(out);
}

/**
 * Reads all non-negative integer values of top-level field `fieldNum` from
 * protobuf message `buf`, handling both unpacked (`wireType 0`) and packed
 * (`wireType 2`) repeated varint encodings.
 */
export function pbVarints(buf: Uint8Array, fieldNum: number): number[] {
  const out: number[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      const [big, p2] = readVarintBig(buf, pos);
      pos = p2;
      if (field === fieldNum) {
        if (big <= BigInt(Number.MAX_SAFE_INTEGER)) out.push(Number(big));
      }
    } else if (wire === 1) {
      if (pos + 8 > buf.length)
        throw new Error("truncated 64-bit protobuf field");
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length)
        throw new Error("truncated 32-bit protobuf field");
      pos += 4;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      if (pos + len > buf.length) {
        throw new Error("truncated length-delimited protobuf field");
      }
      if (field === fieldNum) {
        let sp = pos;
        const end = pos + len;
        while (sp < end) {
          const [v, np] = readVarint(buf, sp);
          out.push(v);
          sp = np;
        }
      }
      pos += len;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Schema checks and rewind cut

/** Expected tables and columns in agy 1.5.17's conversation SQLite database. */
const REWIND_SCHEMA: Record<string, readonly string[]> = {
  steps: ["idx", "step_type"],
  gen_metadata: ["idx", "data"],
  executor_metadata: ["idx", "data"],
};

/** Verifies that `db` has the tables and columns named in `required`. */
export function assertSchema(
  db: Database,
  required: Record<string, readonly string[]>,
): void {
  for (const [table, cols] of Object.entries(required)) {
    const info = db.query(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    if (info.length === 0) {
      throw new Error(
        `Antigravity's store lacks table ${table} (schema differs from agy 1.5.17)`,
      );
    }
    const have = new Set(info.map((c) => c.name));
    for (const col of cols) {
      if (!have.has(col)) {
        throw new Error(
          `Antigravity's store lacks ${table}.${col} (schema differs from agy 1.5.17)`,
        );
      }
    }
  }
}

/**
 * Checks that `db` is valid for rewinding to `stepIndex`, returning the rows
 * in `gen_metadata` and `executor_metadata` to delete alongside `steps >= stepIndex`.
 */
function planCut(
  db: Database,
  stepIndex: number,
): { dropGen: number[]; dropExec: number[] } {
  assertSchema(db, REWIND_SCHEMA);
  const step = db
    .query("SELECT step_type FROM steps WHERE idx = ?")
    .get(stepIndex) as { step_type: number } | null;
  if (!step) {
    throw new Error(
      `Antigravity's conversation holds no step ${stepIndex} to rewind to`,
    );
  }
  if (step.step_type !== STEP_USER_INPUT) {
    throw new Error(
      `step ${stepIndex} is not a user prompt (step_type ${step.step_type}, expected ${STEP_USER_INPUT})`,
    );
  }
  const genRows = db.query("SELECT idx, data FROM gen_metadata").all() as {
    idx: number;
    data: Uint8Array | null;
  }[];
  const dropGen: number[] = [];
  for (const row of genRows) {
    if (!row.data) continue;
    try {
      if (pbVarints(row.data, 2).some((s) => s >= stepIndex)) {
        dropGen.push(row.idx);
      }
    } catch {
      throw new Error(
        `cannot read gen_metadata row ${row.idx} (format differs from agy 1.5.17)`,
      );
    }
  }
  const execRows = db
    .query("SELECT idx, data FROM executor_metadata")
    .all() as {
    idx: number;
    data: Uint8Array | null;
  }[];
  const dropExec: number[] = [];
  for (const row of execRows) {
    if (!row.data) continue;
    try {
      const first = pbVarints(row.data, 2);
      const last = pbVarints(row.data, 3);
      if (
        last.some((s) => s >= stepIndex) ||
        first.some((s) => s >= stepIndex)
      ) {
        dropExec.push(row.idx);
      }
    } catch {
      throw new Error(
        `cannot read executor_metadata row ${row.idx} (format differs from agy 1.5.17)`,
      );
    }
  }
  return { dropGen, dropExec };
}

/**
 * Read-only pre-check before stopping agy: verifies the SQLite file exists,
 * matches agy 1.5.17's schema, and holds a USER_INPUT step at `stepIndex`.
 */
export function checkAntigravityRewind(
  dbPath: string,
  stepIndex: number,
): void {
  if (!existsSync(dbPath)) {
    throw new Error(`Antigravity conversation store not found: ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    planCut(db, stepIndex);
  } finally {
    db.close();
  }
}

/**
 * Cuts an Antigravity conversation SQLite database in place so step `stepIndex`
 * (a USER_INPUT prompt) and everything at or after it are removed, along with
 * matching `gen_metadata` and `executor_metadata` rows. Must be called while
 * no `agy acp` process holds the session (docs/antigravity/E10.org).
 */
export function cutAntigravityDb(dbPath: string, stepIndex: number): void {
  if (!existsSync(dbPath)) {
    throw new Error(`Antigravity conversation store not found: ${dbPath}`);
  }
  const db = new Database(dbPath);
  try {
    const { dropGen, dropExec } = planCut(db, stepIndex);
    db.transaction(() => {
      db.run("DELETE FROM steps WHERE idx >= ?", [stepIndex]);
      for (const idx of dropGen) {
        db.run("DELETE FROM gen_metadata WHERE idx = ?", [idx]);
      }
      for (const idx of dropExec) {
        db.run("DELETE FROM executor_metadata WHERE idx = ?", [idx]);
      }
    })();
  } finally {
    db.close();
  }
}
