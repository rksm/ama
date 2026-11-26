// Antigravity's on-disk conversation store: SQLite database, protobuf payloads,
// and brain-folder transcript. Shared by rewind, fork, and edit so every path
// uses the same schema checks, protobuf wire helpers, and file layout.
//
// Checked against Antigravity CLI 1.5.17 (docs/antigravity/E10.org).

import { Database } from "bun:sqlite";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { antigravityItems } from "./antigravity.ts";
import { EditRefused } from "./edited-copy.ts";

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

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const UTF8_ENCODER = new TextEncoder();

/** Concatenates byte chunks into one Uint8Array. */
export function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Replaces every length-delimited UTF-8 field whose value equals `oldStr`
 * (recursing into nested protobuf messages) with `newStr`, rewriting varint
 * lengths as needed. Returns `{ out, count }`.
 */
export function pbReplaceExactString(
  buf: Uint8Array,
  oldStr: string,
  newStr: string,
): { out: Uint8Array; count: number } {
  const chunks: Uint8Array[] = [];
  let pos = 0;
  let count = 0;
  while (pos < buf.length) {
    const start = pos;
    let tag: number;
    try {
      [tag, pos] = readVarint(buf, pos);
    } catch {
      return { out: buf, count: 0 };
    }
    const wire = tag & 7;
    if (wire === 0) {
      try {
        [, pos] = readVarintBig(buf, pos);
      } catch {
        return { out: buf, count: 0 };
      }
      chunks.push(buf.subarray(start, pos));
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return { out: buf, count: 0 };
      pos += 8;
      chunks.push(buf.subarray(start, pos));
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return { out: buf, count: 0 };
      pos += 4;
      chunks.push(buf.subarray(start, pos));
    } else if (wire === 2) {
      let len: number;
      try {
        [len, pos] = readVarint(buf, pos);
      } catch {
        return { out: buf, count: 0 };
      }
      if (pos + len > buf.length) return { out: buf, count: 0 };
      const payload = buf.subarray(pos, pos + len);
      pos += len;
      const text = UTF8_DECODER.decode(payload);
      let next: Uint8Array = payload;
      if (text === oldStr) {
        next = UTF8_ENCODER.encode(newStr);
        count++;
      } else if (oldStr.length > 0 && text.includes(oldStr)) {
        const sub = pbReplaceExactString(payload, oldStr, newStr);
        if (sub.count > 0) {
          next = sub.out;
          count += sub.count;
        }
      }
      chunks.push(writeVarint(tag), writeVarint(next.length), next);
    } else {
      return { out: buf, count: 0 };
    }
  }
  return count > 0
    ? { out: concatBytes(chunks), count }
    : { out: buf, count: 0 };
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

// ---------------------------------------------------------------------------
// Conversation copy (shared by fork and edit)

const COPY_SCHEMA: Record<string, readonly string[]> = {
  trajectory_meta: ["trajectory_id", "cascade_id"],
  trajectory_metadata_blob: ["id", "data"],
};

/** Brain-folder subdirectories that hold uploaded/tool-result images for the page. */
const MEDIA_DIRS = [
  ".user_uploaded",
  join(".system_generated", "logs", "media"),
  join(".system_generated", "steps"),
] as const;

/**
 * Copies an Antigravity conversation (transcript up to its last newline, brain
 * media files, and a `VACUUM INTO` snapshot of its SQLite database) into
 * `dstDataDir` under `dstId`, updating `trajectory_meta` and
 * `trajectory_metadata_blob`. Safe while the source `agy acp` runs a turn
 * (docs/antigravity/E10.org). Shared by fork and edit.
 */
export function copyAntigravityConversation(options: {
  srcConfigDir: string;
  srcId: string;
  dstDataDir: string;
  dstId: string;
  /** Optional mutation of the copied SQLite DB before moving it into place. */
  mutateDb?: (db: Database) => void;
  /** Optional transformation of the copied transcript bytes (up to its last newline). */
  transformTranscript?: (raw: Buffer) => Buffer;
}): void {
  const { srcConfigDir, srcId, dstDataDir, dstId } = options;
  assertSessionId(srcId);
  assertSessionId(dstId);
  const srcDataDir = resolveAntigravityDataDir(srcConfigDir, srcId);
  const srcDbPath = antigravityDbPath(srcDataDir, srcId);
  if (!existsSync(srcDbPath)) {
    throw new Error(`Antigravity conversation store not found: ${srcDbPath}`);
  }

  const srcBrain = antigravityBrainDir(srcDataDir, srcId);
  const dstBrain = antigravityBrainDir(dstDataDir, dstId);
  const srcTranscript = antigravityTranscriptPath(srcDataDir, srcId);
  const dstTranscript = antigravityTranscriptPath(dstDataDir, dstId);
  const dstDbPath = antigravityDbPath(dstDataDir, dstId);
  const dstDbPart = `${dstDbPath}.part-${crypto.randomUUID().slice(0, 8)}`;

  try {
    // 1. Copy transcript (up to its last complete line) BEFORE snapshotting
    // SQLite so the DB holds at least every step in the transcript.
    if (existsSync(srcTranscript)) {
      const raw = readFileSync(srcTranscript);
      const lastNl = raw.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        const prefix = raw.subarray(0, lastNl + 1);
        const body = options.transformTranscript
          ? options.transformTranscript(prefix)
          : prefix;
        mkdirSync(dirname(dstTranscript), { recursive: true, mode: 0o700 });
        writeFileSync(dstTranscript, body, { mode: 0o600 });
      }
    }

    // Copy brain media subdirectories so prompt and tool-result images render
    // on the copied conversation's page (loadAntigravityImages ignores symlinks).
    for (const sub of MEDIA_DIRS) {
      const from = join(srcBrain, sub);
      if (!existsSync(from)) continue;
      const to = join(dstBrain, sub);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      cpSync(from, to, { recursive: true });
    }

    // 2. Snapshot SQLite with VACUUM INTO (consistent even with an active WAL).
    mkdirSync(dirname(dstDbPath), { recursive: true, mode: 0o700 });
    rmSync(dstDbPart, { force: true });
    const srcDb = new Database(srcDbPath, { readonly: true });
    try {
      assertSchema(srcDb, COPY_SCHEMA);
      srcDb.run(`VACUUM INTO '${dstDbPart.replace(/'/g, "''")}'`);
    } finally {
      srcDb.close();
    }

    // 3. Rewrite cascade_id / trajectory_id and run any caller DB mutation.
    const dstDb = new Database(dstDbPart);
    try {
      assertSchema(dstDb, COPY_SCHEMA);
      dstDb.transaction(() => {
        dstDb.run(
          "UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?",
          [dstId, crypto.randomUUID()],
        );
        const meta = dstDb
          .query("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
          .get() as { data: Uint8Array | null } | null;
        if (meta?.data) {
          const updated = pbReplaceExactString(meta.data, srcId, dstId);
          dstDb.run(
            "UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'",
            [updated.out],
          );
        }
      })();
      options.mutateDb?.(dstDb);
    } finally {
      dstDb.close();
    }
    renameSync(dstDbPart, dstDbPath);
  } catch (err) {
    rmSync(dstDbPart, { force: true });
    rmSync(dstBrain, { recursive: true, force: true });
    throw err;
  }
}

/** Removes the SQLite file and brain folder of a conversation created on a failed fork/edit. */
export function removeAntigravityConversation(
  dataDir: string,
  sessionId: string,
): void {
  assertSessionId(sessionId);
  const dbPath = antigravityDbPath(dataDir, sessionId);
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  rmSync(antigravityBrainDir(dataDir, sessionId), {
    recursive: true,
    force: true,
  });
}

// ---------------------------------------------------------------------------
// Edited copy (prompt and reply edits in SQLite protobuf + copied transcript)

type PbField = {
  field: number;
  wire: number;
  raw: Uint8Array;
  payload?: Uint8Array;
};

/** Splits a protobuf message into its top-level fields, throwing on invalid wire data. */
function parsePbFields(buf: Uint8Array): PbField[] {
  const fields: PbField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      [, pos] = readVarintBig(buf, pos);
      fields.push({ field, wire, raw: buf.subarray(start, pos) });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error("truncated 64-bit field");
      pos += 8;
      fields.push({ field, wire, raw: buf.subarray(start, pos) });
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error("truncated 32-bit field");
      pos += 4;
      fields.push({ field, wire, raw: buf.subarray(start, pos) });
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      if (pos + len > buf.length) throw new Error("truncated bytes field");
      const payload = buf.subarray(pos, pos + len);
      pos += len;
      fields.push({ field, wire, raw: buf.subarray(start, pos), payload });
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

function encodePbBytes(field: number, bytes: Uint8Array): Uint8Array {
  return concatBytes([
    writeVarint(field * 8 + 2),
    writeVarint(bytes.length),
    bytes,
  ]);
}

function encodePbString(field: number, text: string): Uint8Array {
  return encodePbBytes(field, UTF8_ENCODER.encode(text));
}

function hasNonEmpty(fields: PbField[], num: number): boolean {
  return fields.some(
    (f) => f.field === num && f.wire === 2 && (f.payload?.length ?? 0) > 0,
  );
}

/**
 * Replaces the prompt or reply text inside an Antigravity step's protobuf
 * payload, checking agy 1.5.17's field layout and refusing replies that carry
 * signatures or structured steps (docs/antigravity/E10.org).
 */
export function editAntigravityStepPayload(
  stepType: number,
  payload: Uint8Array,
  kind: "prompt" | "reply",
  oldText: string,
  newText: string,
): Uint8Array {
  const expected = kind === "prompt" ? STEP_USER_INPUT : STEP_PLANNER_RESPONSE;
  if (stepType !== expected) {
    throw new EditRefused(
      `Antigravity's store holds step_type ${stepType} instead of ${expected}`,
    );
  }
  let outer: PbField[];
  try {
    outer = parsePbFields(payload);
  } catch {
    throw new EditRefused(
      "Cannot read Antigravity's step payload (format differs from agy 1.5.17)",
    );
  }
  const innerFieldNum = kind === "prompt" ? 19 : 20;
  const innerMatches = outer.filter(
    (f) => f.field === innerFieldNum && f.wire === 2 && f.payload,
  );
  if (innerMatches.length !== 1 || !innerMatches[0]?.payload) {
    throw new EditRefused(
      "Antigravity's step payload does not match agy 1.5.17's layout",
    );
  }
  let inner: PbField[];
  try {
    inner = parsePbFields(innerMatches[0].payload);
  } catch {
    throw new EditRefused(
      "Cannot read Antigravity's step message (format differs from agy 1.5.17)",
    );
  }

  const wanted = oldText.trim();
  let updatedInner: Uint8Array;
  if (kind === "prompt") {
    updatedInner = editUserInput(inner, wanted, newText);
  } else {
    updatedInner = editPlannerResponse(inner, wanted, newText);
  }

  return concatBytes(
    outer.map((f) =>
      f.field === innerFieldNum && f.wire === 2
        ? encodePbBytes(innerFieldNum, updatedInner)
        : f.raw,
    ),
  );
}

/** Rewrites CortexStepUserInput: f2 (user_response), f3[].f1 (TextOrScopeItem), and f1 (query) if present. */
function editUserInput(
  fields: PbField[],
  wanted: string,
  newText: string,
): Uint8Array {
  let matchedResponse = 0;
  let matchedItems = 0;
  const out: Uint8Array[] = [];
  for (const f of fields) {
    if (f.field === 2 && f.wire === 2 && f.payload) {
      if (UTF8_DECODER.decode(f.payload).trim() !== wanted) {
        throw new EditRefused(
          "The transcript keeps this prompt in another form, so the dashboard cannot change it",
        );
      }
      matchedResponse++;
      out.push(encodePbString(2, newText));
      continue;
    }
    if (f.field === 1 && f.wire === 2 && f.payload && f.payload.length > 0) {
      if (UTF8_DECODER.decode(f.payload).trim() !== wanted) {
        throw new EditRefused(
          "The transcript keeps this prompt in another form, so the dashboard cannot change it",
        );
      }
      out.push(encodePbString(1, newText));
      continue;
    }
    if (f.field === 3 && f.wire === 2 && f.payload) {
      let itemFields: PbField[];
      try {
        itemFields = parsePbFields(f.payload);
      } catch {
        out.push(f.raw);
        continue;
      }
      let itemMatched = false;
      const rewrittenItem = itemFields.map((sub) => {
        if (
          sub.field === 1 &&
          sub.wire === 2 &&
          sub.payload &&
          UTF8_DECODER.decode(sub.payload).trim() === wanted
        ) {
          itemMatched = true;
          return encodePbString(1, newText);
        }
        return sub.raw;
      });
      if (itemMatched) {
        matchedItems++;
        out.push(encodePbBytes(3, concatBytes(rewrittenItem)));
        continue;
      }
    }
    out.push(f.raw);
  }
  if (matchedResponse !== 1 || matchedItems !== 1) {
    throw new EditRefused(
      "The transcript keeps this prompt in another form, so the dashboard cannot change it",
    );
  }
  return concatBytes(out);
}

/**
 * Rewrites CortexStepPlannerResponse: f1 (response) and f8 (modified_response),
 * refusing replies that carry signatures (f4, f14, or tool_calls f7.f6/f7) or
 * structured steps (f21).
 */
function editPlannerResponse(
  fields: PbField[],
  wanted: string,
  newText: string,
): Uint8Array {
  if (hasNonEmpty(fields, 4)) {
    throw new EditRefused(
      "Antigravity keeps a signature on this reply, so the dashboard cannot edit it",
    );
  }
  if (hasNonEmpty(fields, 14)) {
    throw new EditRefused(
      "Antigravity keeps a signed thought on this reply, so the dashboard cannot edit it",
    );
  }
  if (fields.some((f) => f.field === 21)) {
    throw new EditRefused(
      "Antigravity keeps structured steps on this reply, so the dashboard cannot edit it",
    );
  }
  for (const f of fields) {
    if (f.field !== 7 || f.wire !== 2 || !f.payload) continue;
    let callFields: PbField[];
    try {
      callFields = parsePbFields(f.payload);
    } catch {
      throw new EditRefused(
        "Cannot read Antigravity's tool call payload (format differs from agy 1.5.17)",
      );
    }
    if (hasNonEmpty(callFields, 6) || hasNonEmpty(callFields, 7)) {
      throw new EditRefused(
        "Antigravity keeps a signature on this reply's tool call, so the dashboard cannot edit it",
      );
    }
  }

  let matchedResponse = 0;
  const out: Uint8Array[] = [];
  for (const f of fields) {
    if (f.field === 1 && f.wire === 2 && f.payload) {
      if (UTF8_DECODER.decode(f.payload).trim() !== wanted) {
        throw new EditRefused(
          "The transcript keeps this reply in another form, so the dashboard cannot change it",
        );
      }
      matchedResponse++;
      out.push(encodePbString(1, newText));
      continue;
    }
    if (f.field === 8 && f.wire === 2 && f.payload) {
      if (UTF8_DECODER.decode(f.payload).trim() !== wanted) {
        throw new EditRefused(
          "The transcript keeps this reply in another form, so the dashboard cannot change it",
        );
      }
      out.push(encodePbString(8, newText));
      continue;
    }
    out.push(f.raw);
  }
  if (matchedResponse !== 1) {
    throw new EditRefused(
      "The transcript keeps this reply in another form, so the dashboard cannot change it",
    );
  }
  return concatBytes(out);
}

/** Rewrites one Antigravity transcript JSON line with the edited prompt or reply text. */
function replaceAntigravityTranscriptLine(
  step: Record<string, unknown>,
  kind: "prompt" | "reply",
  oldText: string,
  newText: string,
): string {
  const content = typeof step.content === "string" ? step.content : "";
  if (kind === "prompt") {
    if (step.type !== "USER_INPUT") {
      throw new EditRefused(
        "The transcript keeps this prompt in another form, so the dashboard cannot change it",
      );
    }
    const open = content.indexOf("<USER_REQUEST>");
    const close = content.lastIndexOf("</USER_REQUEST>");
    let updated: string;
    if (open >= 0 && close >= open) {
      const innerStart = open + "<USER_REQUEST>".length;
      const inner = content
        .slice(innerStart, close)
        .replace(/^\n/, "")
        .replace(/\n$/, "");
      if (inner.trim() !== oldText.trim()) {
        throw new EditRefused(
          "The transcript keeps this prompt in another form, so the dashboard cannot change it",
        );
      }
      updated = `${content.slice(0, innerStart)}\n${newText}\n${content.slice(close)}`;
    } else if (content.trim() === oldText.trim()) {
      updated = newText;
    } else {
      throw new EditRefused(
        "The transcript keeps this prompt in another form, so the dashboard cannot change it",
      );
    }
    return JSON.stringify({ ...step, content: updated });
  }

  if (step.type !== "PLANNER_RESPONSE" || content.trim() !== oldText.trim()) {
    throw new EditRefused(
      "The transcript keeps this reply in another form, so the dashboard cannot change it",
    );
  }
  return JSON.stringify({ ...step, content: newText });
}

const EDIT_SCHEMA: Record<string, readonly string[]> = {
  steps: ["idx", "step_type", "step_payload"],
};

/**
 * Creates a new Antigravity conversation copy in the same data folder under a
 * new UUID with the prompt or reply at transcript byte offset `at`, entry `n`,
 * replaced by `text` in both the copied SQLite protobuf and the copied
 * transcript. Never modifies the source conversation. Throws `EditRefused` on
 * any unsupported or invalid target.
 */
export function writeAntigravityEditedCopy(options: {
  configDir: string;
  sessionId: string;
  at: number;
  n: number;
  text: string;
}): string {
  const { configDir, sessionId, at, n, text } = options;
  assertSessionId(sessionId);
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !Number.isSafeInteger(n) ||
    n < 0
  ) {
    throw new EditRefused("The transcript holds no prompt or reply there");
  }
  if (!text.trim()) {
    throw new EditRefused("The edited text cannot be empty");
  }
  const srcDataDir = resolveAntigravityDataDir(configDir, sessionId);
  const srcTranscript = antigravityTranscriptPath(srcDataDir, sessionId);
  if (!existsSync(srcTranscript)) {
    throw new EditRefused("The dashboard reads no transcript of this agent");
  }
  const raw = readFileSync(srcTranscript);
  const lastNl = raw.lastIndexOf(0x0a);
  if (lastNl < 0) {
    throw new EditRefused("The dashboard reads no transcript of this agent");
  }
  const prefix = raw.subarray(0, lastNl + 1);
  if (at >= prefix.length || (at > 0 && prefix[at - 1] !== 0x0a)) {
    throw new EditRefused("The transcript holds no prompt or reply there");
  }
  const lineEnd = prefix.indexOf(0x0a, at);
  if (lineEnd < 0) {
    throw new EditRefused("The transcript holds no prompt or reply there");
  }

  let step: Record<string, unknown>;
  try {
    const parsed = JSON.parse(prefix.subarray(at, lineEnd).toString("utf8"));
    if (!parsed || typeof parsed !== "object") {
      throw new Error("not an object");
    }
    step = parsed as Record<string, unknown>;
  } catch {
    throw new EditRefused("The transcript holds no prompt or reply there");
  }
  if (typeof step.step_index !== "number") {
    throw new EditRefused("The transcript holds no prompt or reply there");
  }
  const stepIndex = step.step_index;

  // Walk the active branch across the whole transcript so edits to rewound
  // entries or entries hidden behind a compaction are refused.
  const active: { at: number; step: number; type: unknown }[] = [];
  let cursor = 0;
  while (cursor < prefix.length) {
    const nl = prefix.indexOf(0x0a, cursor);
    if (nl < 0) break;
    try {
      const obj = JSON.parse(prefix.subarray(cursor, nl).toString("utf8")) as {
        step_index?: unknown;
        type?: unknown;
      };
      if (typeof obj?.step_index === "number") {
        const prev = active.at(-1)?.step;
        if (prev !== undefined && obj.step_index <= prev) {
          let cut = active.length;
          while (cut > 0 && (active[cut - 1]?.step ?? -1) >= obj.step_index) {
            cut--;
          }
          active.length = cut;
        }
        active.push({ at: cursor, step: obj.step_index, type: obj.type });
      }
    } catch {
      // Skip malformed lines.
    }
    cursor = nl + 1;
  }
  if (!active.some((a) => a.at === at)) {
    throw new EditRefused(
      "A rewind dropped this entry, so the copy does not hold it",
    );
  }
  if (active.some((a) => a.at > at && a.type === "CHECKPOINT")) {
    throw new EditRefused(
      "A compaction after this entry hides it from the model",
    );
  }

  const entries = antigravityItems(step, undefined).filter(
    (i) => i.kind !== "usage",
  );
  const entry = entries[n];
  if (entry?.kind !== "prompt" && entry?.kind !== "reply") {
    throw new EditRefused("The transcript holds no prompt or reply there");
  }
  if (!entry.text.trim()) {
    throw new EditRefused("This entry holds no text");
  }

  const editedLine = replaceAntigravityTranscriptLine(
    step,
    entry.kind,
    entry.text,
    text,
  );
  const editedLineBytes = Buffer.from(editedLine, "utf8");
  const dstId = crypto.randomUUID();

  copyAntigravityConversation({
    srcConfigDir: configDir,
    srcId: sessionId,
    dstDataDir: srcDataDir,
    dstId,
    transformTranscript: (buf) => {
      // Splice the edited line into the exact byte range of the target line.
      if (buf.length < lineEnd + 1) {
        throw new EditRefused("The transcript changed while editing");
      }
      return Buffer.concat([
        buf.subarray(0, at),
        editedLineBytes,
        buf.subarray(lineEnd),
      ]);
    },
    mutateDb: (db) => {
      assertSchema(db, EDIT_SCHEMA);
      const row = db
        .query("SELECT step_type, step_payload FROM steps WHERE idx = ?")
        .get(stepIndex) as {
        step_type: number;
        step_payload: Uint8Array | null;
      } | null;
      if (!row?.step_payload) {
        throw new EditRefused(`Antigravity's store holds no step ${stepIndex}`);
      }
      const nextPayload = editAntigravityStepPayload(
        row.step_type,
        row.step_payload,
        entry.kind,
        entry.text,
        text,
      );
      db.run("UPDATE steps SET step_payload = ? WHERE idx = ?", [
        nextPayload,
        stepIndex,
      ]);
    },
  });

  return dstId;
}
