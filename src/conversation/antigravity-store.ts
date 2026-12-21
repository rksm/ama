// Antigravity's on-disk conversation store: SQLite database, protobuf payloads,
// and brain-folder transcript. Shared by rewind, fork, edit, and the adapter's
// transcript helpers so every path uses the same schema checks, protobuf wire
// helpers, and file layout.
//
// Checked against Antigravity CLI 1.5.17–1.5.25 (BRIEF.org, "Antigravity's ACP mode").

import { constants, Database } from "bun:sqlite";
import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  antigravityActiveWalk,
  antigravityItems,
  antigravityStepIndexFromPrefix,
} from "./antigravity.ts";
import { EditRefused } from "./edited-copy.ts";
import { isShown } from "./entries.ts";

/**
 * The folder, inside the Gemini folder, of the agents' own data folders,
 * one per agent ID. agy takes a data folder only as a path inside the
 * Gemini folder, and only in `agy acp`, so a terminal's agy cannot open an
 * agent's conversation (docs/antigravity/SHORTCOMINGS.org).
 */
export const AGENT_FOLDERS = "ama";

/**
 * Opens agy's SQLite store, also only to read it. Not `readonly`: Apple's
 * SQLite, which Bun uses on macOS, cannot open a WAL database read-only while
 * its `-wal` and `-shm` files are missing, as after agy exits (SQLITE_CANTOPEN).
 * A read-write open creates them, as a read-only open does on Linux. It never
 * creates the database itself.
 */
function openStore(dbPath: string): Database {
  return new Database(dbPath, { readwrite: true });
}

/** SQLite step_type values observed in agy 1.5.17 (docs/antigravity/SHORTCOMINGS.org). */
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;

const SESSION_ID = /^[A-Za-z0-9_-]+$/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const textOf = (bytes: Uint8Array): string => UTF8_DECODER.decode(bytes);

/**
 * Validates `sessionId` and resolves the conversation's on-disk paths. When
 * `resolve` is true, falls back to `<configDir>/antigravity-cli` for older
 * records that named `<geminiDir>` instead of a per-agent data folder.
 */
function storePaths(configDir: string, sessionId: string, resolve = true) {
  if (!SESSION_ID.test(sessionId)) {
    throw new Error(`invalid Antigravity session ID: ${sessionId}`);
  }
  const dbIn = (dir: string) => join(dir, "conversations", `${sessionId}.db`);
  let dataDir = configDir;
  if (resolve && !existsSync(dbIn(configDir))) {
    const legacy = join(configDir, "antigravity-cli");
    if (existsSync(dbIn(legacy))) dataDir = legacy;
  }
  const brain = join(dataDir, "brain", sessionId);
  return {
    dataDir,
    db: dbIn(dataDir),
    brain,
    transcript: join(
      brain,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    ),
  };
}

/**
 * The data folder that holds the conversation: `configDir`, or agy's default
 * folder inside it for a record from before the per-agent folders.
 */
export function antigravityDataDir(configDir: string, sessionId: string) {
  return storePaths(configDir, sessionId).dataDir;
}

/** Size in bytes of the conversation's transcript file, or 0 if absent. */
export function antigravityTranscriptBytes(
  configDir: string,
  sessionId: string,
): number {
  const { transcript } = storePaths(configDir, sessionId);
  try {
    return statSync(transcript).size;
  } catch {
    return 0;
  }
}

/**
 * Reads complete lines appended to `transcript_full.jsonl` from `offset` and
 * returns the newest PLANNER_RESPONSE call's prompt, cache-read tokens, and
 * empirical cache life (via `antigravityItems`'s `usage.spent`), advancing
 * `offset` only past the last newline so a half-written trailing line is never
 * skipped.
 */
export function readAntigravityCacheCall(
  configDir: string,
  sessionId: string,
  offset: number,
): {
  offset: number;
  call: { prompt: number; read: number; life: number | null } | null;
} {
  const { transcript } = storePaths(configDir, sessionId);
  let fd: number;
  try {
    fd = openSync(transcript, "r");
  } catch {
    return { offset, call: null };
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, Math.min(offset, size));
    if (size <= start) return { offset: start, call: null };
    const buf = Buffer.allocUnsafe(size - start);
    let filled = 0;
    while (filled < buf.length) {
      const n = readSync(fd, buf, filled, buf.length - filled, start + filled);
      if (n <= 0) break;
      filled += n;
    }
    const view = buf.subarray(0, filled);
    const lastNewline = view.lastIndexOf(0x0a);
    if (lastNewline < 0) return { offset: start, call: null };
    const nextOffset = start + lastNewline + 1;
    const lines = textOf(view.subarray(0, lastNewline)).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line?.includes('"PLANNER_RESPONSE"')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const usage = antigravityItems(parsed, null).find(
        (item) => item.kind === "usage",
      );
      if (!usage?.spent) continue;
      const prompt =
        usage.spent.input + usage.spent.cacheRead + usage.spent.cacheWrite;
      if (prompt > 0) {
        return {
          offset: nextOffset,
          call: {
            prompt,
            read: usage.spent.cacheRead,
            life: usage.spent.life ?? null,
          },
        };
      }
    }
    return { offset: nextOffset, call: null };
  } finally {
    closeSync(fd);
  }
}

function uriToPath(raw: string): string | null {
  if (raw.startsWith("file://")) {
    try {
      return fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  return raw.startsWith("/") ? raw : null;
}

/**
 * Opens agy's store as an immutable file: SQLite then takes no lock, and
 * writes, checkpoints, and deletes nothing, also no -wal or -shm file. It
 * ignores what a -wal file holds, so it suits only a store without one.
 * Bun reads the URI only with SQLITE_OPEN_URI.
 */
function openImmutable(dbPath: string): Database {
  const path = dbPath.replace(/[%?#]/g, (c) => encodeURIComponent(c));
  return new Database(
    `file:${path}?immutable=1`,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
}

/**
 * Reads the working folder of an Antigravity conversation from its SQLite
 * `trajectory_metadata_blob` ('main'). It only reads the database, but its
 * open can checkpoint a store's WAL, unless `immutable` holds (openImmutable),
 * as for the session search, which must change no store of another agy.
 * Field 7 (repeated URI) and field 1.1 (workspace metadata URI) both record
 * the session's cwd first as a percent-encoded `file://` URI (BRIEF.org, "Antigravity's ACP mode").
 * Returns null when the blob has no workspace URI.
 */
export function readAntigravityCwd(
  dbPath: string,
  { immutable = false } = {},
): string | null {
  const db = immutable ? openImmutable(dbPath) : openStore(dbPath);
  try {
    assertSchema(db, { trajectory_metadata_blob: ["id", "data"] });
    const meta = db
      .query("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
      .get() as { data: Uint8Array | null } | null;
    if (!meta?.data) return null;
    let fields: PbField[];
    try {
      fields = parsePbFields(meta.data);
    } catch {
      throw new Error(
        "cannot read trajectory_metadata_blob (format differs from agy 1.5.17)",
      );
    }
    for (const f of fields) {
      if (f.field !== 7 || !f.payload) continue;
      const path = uriToPath(textOf(f.payload));
      if (path) return path;
    }
    for (const f of fields) {
      if (f.field !== 1 || !f.payload) continue;
      let subs: PbField[];
      try {
        subs = parsePbFields(f.payload);
      } catch {
        continue;
      }
      for (const s of subs) {
        if (s.field !== 1 || !s.payload) continue;
        const path = uriToPath(textOf(s.payload));
        if (path) return path;
      }
    }
    return null;
  } finally {
    db.close();
  }
}

/**
 * Looks for an Antigravity session under `geminiDir`: in agy's default data
 * folder (`antigravity-cli`, used by terminal `agy`) and in each agent's own
 * data folder (`ama/<agent ID>`). It only reads the stores; returns the newest
 * matching data folder and its decoded working directory, or null if absent.
 */
export function findAntigravitySession(
  geminiDir: string,
  sessionId: string,
): { configDir: string; cwd: string } | null {
  if (!SESSION_ID.test(sessionId)) return null;
  const candidates: string[] = [join(geminiDir, "antigravity-cli")];
  const agentsRoot = join(geminiDir, AGENT_FOLDERS);
  try {
    for (const entry of readdirSync(agentsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push(join(agentsRoot, entry.name));
    }
  } catch {
    // No per-agent folder yet.
  }
  let best: { dir: string; db: string; mtime: number } | null = null;
  for (const dir of candidates) {
    const db = join(dir, "conversations", `${sessionId}.db`);
    let mtime: number;
    try {
      const st = statSync(db);
      if (!st.isFile()) continue;
      mtime = st.mtimeMs;
    } catch {
      continue;
    }
    try {
      const wal = statSync(`${db}-wal`);
      if (wal.mtimeMs > mtime) mtime = wal.mtimeMs;
    } catch {
      // No active WAL.
    }
    if (!best || mtime > best.mtime) best = { dir, db, mtime };
  }
  if (!best) return null;
  const cwd = readAntigravityCwd(best.db);
  if (!cwd) throw new Error(`${best.db} names no folder`);
  return { configDir: best.dir, cwd };
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire-format helpers

type PbField = {
  field: number;
  raw: Uint8Array;
  varint?: bigint;
  payload?: Uint8Array;
};

/** Reads an unsigned protobuf varint as BigInt so 10-byte signed values advance cleanly. */
function readVarint(buf: Uint8Array, pos: number): [bigint, number] {
  let val = 0n;
  for (let shift = 0n; pos < buf.length && shift < 70n; shift += 7n) {
    const b = buf[pos++] as number;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, pos];
  }
  throw new Error("malformed protobuf varint");
}

function toSafeInt(v: bigint): number {
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("protobuf varint out of range");
  }
  return Number(v);
}

function writeVarint(val: number): Uint8Array {
  const out: number[] = [];
  for (let n = val; ; n = Math.floor(n / 128)) {
    if (n < 0x80) {
      out.push(n);
      return new Uint8Array(out);
    }
    out.push((n & 0x7f) | 0x80);
  }
}

/** Splits a protobuf message into its top-level fields, throwing on malformed wire data. */
function parsePbFields(buf: Uint8Array): PbField[] {
  const fields: PbField[] = [];
  for (let pos = 0; pos < buf.length; ) {
    const start = pos;
    const [rawTag, p1] = readVarint(buf, pos);
    const tag = toSafeInt(rawTag);
    pos = p1;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      const [varint, p2] = readVarint(buf, pos);
      pos = p2;
      fields.push({ field, raw: buf.subarray(start, pos), varint });
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (pos + size > buf.length) {
        throw new Error(`truncated ${size * 8}-bit protobuf field`);
      }
      pos += size;
      fields.push({ field, raw: buf.subarray(start, pos) });
    } else if (wire === 2) {
      const [rawLen, p2] = readVarint(buf, pos);
      const len = toSafeInt(rawLen);
      pos = p2;
      if (pos + len > buf.length) {
        throw new Error("truncated length-delimited protobuf field");
      }
      const payload = buf.subarray(pos, pos + len);
      pos += len;
      fields.push({ field, raw: buf.subarray(start, pos), payload });
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

/** Reads all safe-integer values of field `fieldNum`, both unpacked (wire 0) and packed (wire 2). */
function pbVarints(buf: Uint8Array, fieldNum: number): number[] {
  const out: number[] = [];
  for (const f of parsePbFields(buf)) {
    if (f.field !== fieldNum) continue;
    if (f.varint !== undefined) {
      if (f.varint <= BigInt(Number.MAX_SAFE_INTEGER)) {
        out.push(Number(f.varint));
      }
    } else if (f.payload) {
      for (let pos = 0; pos < f.payload.length; ) {
        const [v, next] = readVarint(f.payload, pos);
        out.push(toSafeInt(v));
        pos = next;
      }
    }
  }
  return out;
}

function encodePb(field: number, value: Uint8Array | string): Uint8Array {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([
    writeVarint(field * 8 + 2),
    writeVarint(bytes.length),
    bytes,
  ]);
}

const hasNonEmpty = (fields: PbField[], num: number) =>
  fields.some((f) => f.field === num && (f.payload?.length ?? 0) > 0);

// ---------------------------------------------------------------------------
// Schema checks and rewind cut

function assertSchema(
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

function rewindDb(
  configDir: string,
  sessionId: string,
  promptId: string,
  cut: boolean,
): void {
  const stepIndex = /^\d+$/.test(promptId) ? Number(promptId) : -1;
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) {
    throw new Error(`invalid Antigravity step index: ${promptId}`);
  }
  const { db: dbPath } = storePaths(configDir, sessionId);
  if (!existsSync(dbPath)) {
    throw new Error(`Antigravity conversation store not found: ${dbPath}`);
  }
  const db = openStore(dbPath);
  try {
    assertSchema(db, {
      steps: ["idx", "step_type"],
      gen_metadata: ["idx", "data"],
      executor_metadata: ["idx", "data"],
    });
    const step = db
      .query("SELECT step_type FROM steps WHERE idx = ?")
      .get(stepIndex) as { step_type: number } | null;
    if (!step) {
      throw new Error(
        `Antigravity's conversation holds no step ${stepIndex} to rewind to`,
      );
    }
    if (step.step_type !== USER_INPUT) {
      throw new Error(
        `step ${stepIndex} is not a user prompt (step_type ${step.step_type}, expected ${USER_INPUT})`,
      );
    }
    const dropFrom = (table: string, fields: number[]) => {
      const rows = db.query(`SELECT idx, data FROM ${table}`).all() as {
        idx: number;
        data: Uint8Array | null;
      }[];
      const drop: number[] = [];
      for (const { idx, data } of rows) {
        if (!data) continue;
        try {
          if (
            fields.some((f) => pbVarints(data, f).some((s) => s >= stepIndex))
          ) {
            drop.push(idx);
          }
        } catch {
          throw new Error(
            `cannot read ${table} row ${idx} (format differs from agy 1.5.17)`,
          );
        }
      }
      return drop;
    };
    const dropGen = dropFrom("gen_metadata", [2]);
    const dropExec = dropFrom("executor_metadata", [2, 3]);
    if (!cut) return;
    db.transaction(() => {
      db.run("DELETE FROM steps WHERE idx >= ?", [stepIndex]);
      for (const idx of dropGen)
        db.run("DELETE FROM gen_metadata WHERE idx = ?", [idx]);
      for (const idx of dropExec)
        db.run("DELETE FROM executor_metadata WHERE idx = ?", [idx]);
    })();
  } finally {
    db.close();
  }
}

/** Read-only pre-check before stopping agy: verifies store, schema, and target USER_INPUT step. */
export function checkAntigravityRewind(
  configDir: string,
  sessionId: string,
  promptId: string,
): void {
  rewindDb(configDir, sessionId, promptId, false);
}

/**
 * Cuts an Antigravity SQLite store in place from `promptId` on, along with
 * matching metadata rows. Must run while no `agy acp` process holds the session.
 */
export function cutAntigravityDb(
  configDir: string,
  sessionId: string,
  promptId: string,
): void {
  rewindDb(configDir, sessionId, promptId, true);
}

// ---------------------------------------------------------------------------
// Conversation copy (shared by fork and edit)

/** Brain-folder subdirectories that hold uploaded/tool-result images for the page. */
const MEDIA_DIRS = [
  ".user_uploaded",
  join(".system_generated", "logs", "media"),
  join(".system_generated", "steps"),
] as const;

function rewriteMetadataCascadeId(
  data: Uint8Array,
  srcId: string,
  dstId: string,
): Uint8Array {
  let fields: PbField[];
  try {
    fields = parsePbFields(data);
  } catch {
    throw new Error(
      "cannot read trajectory_metadata_blob (format differs from agy 1.5.17)",
    );
  }
  let matched = 0;
  const out = fields.map((f) => {
    if (f.field !== 6 || !f.payload) return f.raw;
    if (textOf(f.payload) !== srcId) {
      throw new Error(
        "trajectory_metadata_blob field 6 does not name the source conversation (schema differs from agy 1.5.17)",
      );
    }
    matched++;
    return encodePb(6, dstId);
  });
  if (matched !== 1) {
    throw new Error(
      "trajectory_metadata_blob lacks field 6 cascade_id (schema differs from agy 1.5.17)",
    );
  }
  return Buffer.concat(out);
}

function copyConversation(
  options: {
    srcConfigDir: string;
    srcId: string;
    dstDataDir: string;
    dstId: string;
  },
  extra?: { transcriptBytes?: Uint8Array; mutateDb?: (db: Database) => void },
): void {
  const { srcConfigDir, srcId, dstDataDir, dstId } = options;
  const src = storePaths(srcConfigDir, srcId);
  const dst = storePaths(dstDataDir, dstId, false);
  if (!existsSync(src.db)) {
    throw new Error(`Antigravity conversation store not found: ${src.db}`);
  }
  const dstDbPart = `${dst.db}.part-${crypto.randomUUID().slice(0, 8)}`;

  try {
    // 1. Write the transcript (up to its last complete line) BEFORE snapshotting
    // SQLite so the DB holds at least every step in the transcript.
    let transcript = extra?.transcriptBytes;
    if (transcript === undefined && existsSync(src.transcript)) {
      const raw = readFileSync(src.transcript);
      const lastNl = raw.lastIndexOf(0x0a);
      if (lastNl >= 0) transcript = raw.subarray(0, lastNl + 1);
    }
    if (transcript !== undefined) {
      mkdirSync(dirname(dst.transcript), { recursive: true, mode: 0o700 });
      writeFileSync(dst.transcript, transcript, { mode: 0o600 });
    }

    // Copy brain media subdirectories (loadAntigravityImages ignores symlinks).
    for (const sub of MEDIA_DIRS) {
      const from = join(src.brain, sub);
      if (!existsSync(from)) continue;
      const to = join(dst.brain, sub);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      cpSync(from, to, { recursive: true });
    }

    // 2. Snapshot SQLite with VACUUM INTO (consistent even with an active WAL).
    mkdirSync(dirname(dst.db), { recursive: true, mode: 0o700 });
    rmSync(dstDbPart, { force: true });
    const srcDb = openStore(src.db);
    try {
      assertSchema(srcDb, {
        trajectory_meta: ["trajectory_id", "cascade_id"],
        trajectory_metadata_blob: ["id", "data"],
      });
      srcDb.run(`VACUUM INTO '${dstDbPart.replace(/'/g, "''")}'`);
    } finally {
      srcDb.close();
    }

    // 3. Rewrite cascade_id / trajectory_id and apply any caller DB mutation.
    const dstDb = new Database(dstDbPart);
    try {
      dstDb.transaction(() => {
        const metaCount = dstDb
          .query("SELECT COUNT(*) as c FROM trajectory_meta")
          .get() as { c: number } | null;
        if (metaCount?.c !== 1) {
          throw new Error(
            `Antigravity's store holds ${metaCount?.c ?? 0} trajectory_meta rows (schema differs from agy 1.5.17)`,
          );
        }
        dstDb.run(
          "UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?",
          [dstId, crypto.randomUUID()],
        );
        const meta = dstDb
          .query("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
          .get() as { data: Uint8Array | null } | null;
        if (!meta?.data) {
          throw new Error(
            "Antigravity's store lacks trajectory_metadata_blob 'main' (schema differs from agy 1.5.17)",
          );
        }
        dstDb.run(
          "UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'",
          [rewriteMetadataCascadeId(meta.data, srcId, dstId)],
        );
      })();
      extra?.mutateDb?.(dstDb);
    } finally {
      dstDb.close();
    }
    renameSync(dstDbPart, dst.db);
  } catch (err) {
    rmSync(dstDbPart, { force: true });
    rmSync(dst.brain, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Copies an Antigravity conversation (transcript up to its last newline, brain
 * media, and a `VACUUM INTO` SQLite snapshot) into `dstDataDir` under `dstId`.
 * Safe while the source `agy acp` runs a turn (docs/antigravity/SHORTCOMINGS.org).
 */
export function copyAntigravityConversation(options: {
  srcConfigDir: string;
  srcId: string;
  dstDataDir: string;
  dstId: string;
}): void {
  copyConversation(options);
}

/**
 * Cuts a fork's fresh copy before the prompt step `promptId` (BRIEF.org,
 * "Branches"): the store as a rewind cuts it, and the transcript before the
 * newest line of that step, which is in the active walk, so that the copy
 * shows none of what it dropped. Runs before any agy opens the copy.
 */
export function cutAntigravityCopy(
  dataDir: string,
  sessionId: string,
  promptId: string,
): void {
  cutAntigravityDb(dataDir, sessionId, promptId);
  const { transcript } = storePaths(dataDir, sessionId);
  if (!existsSync(transcript)) return;
  const text = readFileSync(transcript, "latin1");
  let end: number | null = null;
  for (let at = 0; at < text.length; ) {
    const next = text.indexOf("\n", at);
    if (
      antigravityStepIndexFromPrefix(text.slice(at, at + 64)) ===
      Number(promptId)
    )
      end = at;
    if (next === -1) break;
    at = next + 1;
  }
  if (end !== null) truncateSync(transcript, end);
}

/** Removes the SQLite file, annotation, summary row, and brain folder created on a failed fork/edit/switch. */
export function removeAntigravityConversation(
  dataDir: string,
  sessionId: string,
): void {
  const { dataDir: resolved, db, brain } = storePaths(dataDir, sessionId);
  for (const p of [db, `${db}-wal`, `${db}-shm`]) rmSync(p, { force: true });
  rmSync(join(resolved, "annotations", `${sessionId}.pbtxt`), { force: true });
  rmSync(brain, { recursive: true, force: true });
  const summaryPath = join(resolved, "conversation_summaries.db");
  if (existsSync(summaryPath)) {
    try {
      const summaryDb = new Database(summaryPath);
      try {
        summaryDb.run(
          "DELETE FROM conversation_summaries WHERE conversation_id = ?",
          [sessionId],
        );
      } finally {
        summaryDb.close();
      }
    } catch {
      // Best-effort cleanup of OmniSession's summary row.
    }
  }
}

/**
 * Writes the switch marker as the opening line of an OmniSession-materialized
 * Antigravity session's `transcript_full.jsonl` at the SQLite store's newest
 * `step_index`. `agy acp` appends new turns starting at `maxIdx + 1`, so the
 * conversation page shows the switch divider immediately (even before the first
 * prompt), keeps imported history out of this stint's own part, and avoids a
 * false rewind in `antigravityActiveWalk`.
 */
export function writeAntigravitySwitchMarker(
  dataDir: string,
  sessionId: string,
  markerText: string,
): void {
  const { db: dbPath, transcript } = storePaths(dataDir, sessionId, false);
  if (!existsSync(dbPath)) {
    throw new Error(`Antigravity conversation store not found: ${dbPath}`);
  }
  const db = openStore(dbPath);
  let maxIdx: number;
  try {
    assertSchema(db, { steps: ["idx"] });
    const row = db.query("SELECT MAX(idx) AS maxIdx FROM steps").get() as {
      maxIdx: number | null;
    } | null;
    maxIdx = typeof row?.maxIdx === "number" ? row.maxIdx : 0;
  } finally {
    db.close();
  }
  mkdirSync(dirname(transcript), { recursive: true, mode: 0o700 });
  const line = JSON.stringify({
    step_index: maxIdx,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: new Date().toISOString(),
    content: markerText,
  });
  const part = `${transcript}.part-${crypto.randomUUID().slice(0, 8)}`;
  writeFileSync(part, `${line}\n`, { mode: 0o600 });
  renameSync(part, transcript);
}

// ---------------------------------------------------------------------------
// Edited copy (prompt and reply edits in SQLite protobuf + copied transcript)

const wrongForm = (kind: "prompt" | "reply") =>
  new EditRefused(
    `The transcript keeps this ${kind} in another form, so the dashboard cannot change it`,
  );

function parseOrRefuse(buf: Uint8Array, what: string): PbField[] {
  try {
    return parsePbFields(buf);
  } catch {
    throw new EditRefused(
      `Cannot read Antigravity's ${what} (format differs from agy 1.5.17)`,
    );
  }
}

/**
 * Replaces the prompt or reply text inside an Antigravity step's protobuf
 * payload, checking agy 1.5.17's field layout and refusing replies that carry
 * signatures or structured steps (docs/antigravity/SHORTCOMINGS.org).
 */
export function editAntigravityStepPayload(
  stepType: number,
  payload: Uint8Array,
  kind: "prompt" | "reply",
  oldText: string,
  newText: string,
): Uint8Array {
  const expected = kind === "prompt" ? USER_INPUT : PLANNER_RESPONSE;
  if (stepType !== expected) {
    throw new EditRefused(
      `Antigravity's store holds step_type ${stepType} instead of ${expected}`,
    );
  }
  const outer = parseOrRefuse(payload, "step payload");
  const innerNum = kind === "prompt" ? 19 : 20;
  const innerMatches = outer.filter((f) => f.field === innerNum && f.payload);
  if (innerMatches.length !== 1 || !innerMatches[0]?.payload) {
    throw new EditRefused(
      "Antigravity's step payload does not match agy 1.5.17's layout",
    );
  }
  const inner = parseOrRefuse(innerMatches[0].payload, "step message");
  const wanted = oldText.trim();
  const updated =
    kind === "prompt"
      ? editUserInput(inner, wanted, newText)
      : editPlannerResponse(inner, wanted, newText);
  return Buffer.concat(
    outer.map((f) =>
      f.field === innerNum && f.payload ? encodePb(innerNum, updated) : f.raw,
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
  const out = fields.map((f) => {
    if (!f.payload) return f.raw;
    if (f.field === 2 || (f.field === 1 && f.payload.length > 0)) {
      if (textOf(f.payload).trim() !== wanted) throw wrongForm("prompt");
      if (f.field === 2) matchedResponse++;
      return encodePb(f.field, newText);
    }
    if (f.field === 3) {
      let subs: PbField[];
      try {
        subs = parsePbFields(f.payload);
      } catch {
        return f.raw;
      }
      let hit = false;
      const next = subs.map((s) => {
        if (s.field === 1 && s.payload && textOf(s.payload).trim() === wanted) {
          hit = true;
          return encodePb(1, newText);
        }
        return s.raw;
      });
      if (hit) {
        matchedItems++;
        return encodePb(3, Buffer.concat(next));
      }
    }
    return f.raw;
  });
  if (matchedResponse !== 1 || matchedItems !== 1) throw wrongForm("prompt");
  return Buffer.concat(out);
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
  const refuse = (what: string): never => {
    throw new EditRefused(
      `Antigravity keeps ${what} on this reply, so the dashboard cannot edit it`,
    );
  };
  if (hasNonEmpty(fields, 4)) refuse("a signature");
  if (hasNonEmpty(fields, 14)) refuse("a signed thought");
  if (fields.some((f) => f.field === 21)) refuse("structured steps");
  for (const f of fields) {
    if (f.field !== 7 || !f.payload) continue;
    const call = parseOrRefuse(f.payload, "tool call payload");
    if (hasNonEmpty(call, 6) || hasNonEmpty(call, 7)) {
      throw new EditRefused(
        "Antigravity keeps a signature on this reply's tool call, so the dashboard cannot edit it",
      );
    }
  }
  let matched = 0;
  const out = fields.map((f) => {
    if ((f.field === 1 || f.field === 8) && f.payload) {
      if (textOf(f.payload).trim() !== wanted) throw wrongForm("reply");
      if (f.field === 1) matched++;
      return encodePb(f.field, newText);
    }
    return f.raw;
  });
  if (matched !== 1) throw wrongForm("reply");
  return Buffer.concat(out);
}

function replaceTranscriptLine(
  step: Record<string, unknown>,
  kind: "prompt" | "reply",
  oldText: string,
  newText: string,
): string {
  const content = typeof step.content === "string" ? step.content : "";
  const wanted = oldText.trim();
  if (kind === "prompt") {
    if (step.type !== "USER_INPUT") throw wrongForm(kind);
    const open = content.indexOf("<USER_REQUEST>");
    const close = content.lastIndexOf("</USER_REQUEST>");
    if (open >= 0 && close >= open) {
      const start = open + "<USER_REQUEST>".length;
      if (content.slice(start, close).trim() !== wanted) throw wrongForm(kind);
      return JSON.stringify({
        ...step,
        content: `${content.slice(0, start)}\n${newText}\n${content.slice(close)}`,
      });
    }
  } else if (step.type !== "PLANNER_RESPONSE") {
    throw wrongForm(kind);
  }
  if (content.trim() !== wanted) throw wrongForm(kind);
  return JSON.stringify({ ...step, content: newText });
}

/**
 * Creates a new Antigravity conversation copy in the same data folder under a
 * new UUID with the prompt or reply at transcript byte offset `at`, entry `n`,
 * replaced by `text` in both the copied SQLite protobuf and the copied
 * transcript. Never modifies the source conversation.
 */
export function writeAntigravityEditedCopy(options: {
  configDir: string;
  sessionId: string;
  at: number;
  n: number;
  text: string;
}): string {
  const { configDir, sessionId, at, n, text } = options;
  const src = storePaths(configDir, sessionId);
  const noEntry = "The transcript holds no prompt or reply there";
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !Number.isSafeInteger(n) ||
    n < 0
  ) {
    throw new EditRefused(noEntry);
  }
  if (!text.trim()) throw new EditRefused("The edited text cannot be empty");
  if (!existsSync(src.transcript)) {
    throw new EditRefused("The dashboard reads no transcript of this agent");
  }
  const raw = readFileSync(src.transcript);
  const lastNl = raw.lastIndexOf(0x0a);
  if (lastNl < 0) {
    throw new EditRefused("The dashboard reads no transcript of this agent");
  }
  const prefix = raw.subarray(0, lastNl + 1);

  // Walk the whole transcript once to locate `at` and compute the active branch
  // (refusing rewound or pre-compaction entries and shifting `n` on rewind lines).
  const rows: { at: number; step_index: number; type?: unknown }[] = [];
  let step: Record<string, unknown> | undefined;
  let lineEnd = -1;
  for (let cursor = 0; cursor < prefix.length; ) {
    const nl = prefix.indexOf(0x0a, cursor);
    if (nl < 0) break;
    const rawLine = prefix.subarray(cursor, nl).toString("utf8");
    try {
      const obj = JSON.parse(rawLine) as Record<string, unknown>;
      if (
        obj &&
        typeof obj === "object" &&
        typeof obj.step_index === "number"
      ) {
        rows.push({ at: cursor, step_index: obj.step_index, type: obj.type });
        if (cursor === at) {
          step = obj;
          lineEnd = nl;
        }
      }
    } catch {
      const step_index = antigravityStepIndexFromPrefix(rawLine);
      if (step_index !== undefined) rows.push({ at: cursor, step_index });
    }
    cursor = nl + 1;
  }
  if (!step || lineEnd < 0) throw new EditRefused(noEntry);
  const stepIndex = step.step_index as number;

  const { active, rewound: branchStarts } = antigravityActiveWalk(rows);
  const targetRow = active.find((a) => a.at === at);
  if (!targetRow) {
    throw new EditRefused(
      "A rewind dropped this entry, so the copy does not hold it",
    );
  }
  if (active.some((a) => a.at > at && a.type === "CHECKPOINT")) {
    throw new EditRefused(
      "A compaction after this entry hides it from the model",
    );
  }

  const entryIndex = branchStarts.has(targetRow) ? n - 1 : n;
  const entries = antigravityItems(step, undefined).filter(isShown);
  const entry = entryIndex >= 0 ? entries[entryIndex] : undefined;
  if (entry?.kind !== "prompt" && entry?.kind !== "reply") {
    throw new EditRefused(noEntry);
  }
  if (!entry.text.trim()) throw new EditRefused("This entry holds no text");

  const editedLine = replaceTranscriptLine(step, entry.kind, entry.text, text);
  const dstId = crypto.randomUUID();
  copyConversation(
    {
      srcConfigDir: configDir,
      srcId: sessionId,
      dstDataDir: src.dataDir,
      dstId,
    },
    {
      transcriptBytes: Buffer.concat([
        prefix.subarray(0, at),
        Buffer.from(editedLine, "utf8"),
        prefix.subarray(lineEnd),
      ]),
      mutateDb: (db) => {
        assertSchema(db, { steps: ["idx", "step_type", "step_payload"] });
        const row = db
          .query("SELECT step_type, step_payload FROM steps WHERE idx = ?")
          .get(stepIndex) as {
          step_type: number;
          step_payload: Uint8Array | null;
        } | null;
        if (!row?.step_payload) {
          throw new EditRefused(
            `Antigravity's store holds no step ${stepIndex}`,
          );
        }
        db.run("UPDATE steps SET step_payload = ? WHERE idx = ?", [
          editAntigravityStepPayload(
            row.step_type,
            row.step_payload,
            entry.kind,
            entry.text,
            text,
          ),
          stepIndex,
        ]);
      },
    },
  );
  return dstId;
}
