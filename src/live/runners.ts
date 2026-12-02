// The runners' part of an apply (BRIEF.org, "The live commit, the snapshots,
// and the apply", steps 5 and 6). Each open runner whose logic's code
// differs from the commit's takes a reload, and its holder starts the next
// logic from the snapshot that current names (runner.ts). The health check
// waits until each one answers again on the commit, with its agent open. A
// runner without a holder takes no reload: its row asks for a Restart.

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { send } from "../runner/commands.ts";
import { type Env, sessionPaths, sessionsDir } from "../runner/paths.ts";
import type { AgentRecord } from "../runner/record.ts";
import { shownRecord } from "../runner/units.ts";
import { codeDir, tryRun } from "./code.ts";

/** How long the reloaded runners may take to answer on the new commit. */
const HEALTH_MS = 20_000;

/**
 * Reloads each runner whose logic's code differs from the commit's, and
 * checks that each runs the commit. Returns what failed, or null.
 */
export async function moveRunners(
  commit: string,
  env: Env,
  say: (line: string) => void,
): Promise<string | null> {
  const own = await logicHash(commit, env);
  const moving: AgentRecord[] = [];
  for (const record of await openRunners(env)) {
    const code = record.run?.version ?? "";
    if (code === commit) continue;
    if (own !== null && (await logicHash(code, env)) === own) continue;
    moving.push(record);
  }
  if (moving.length === 0) return null;
  say(`${moving.length} runners take the new logic`);
  return reload(moving, env, (r) => r.run?.version === commit);
}

/**
 * Reloads the runners that run the commit, after its apply failed, so that
 * their holders start them on current again. Returns what failed, or null.
 */
export async function moveRunnersBack(
  commit: string,
  env: Env,
): Promise<string | null> {
  const moving = (await openRunners(env)).filter(
    (r) => r.run?.version === commit,
  );
  return reload(moving, env, (r) => r.run?.version !== commit);
}

/** The open agents on this machine, in every session, whose runner has a holder. */
async function openRunners(env: Env): Promise<AgentRecord[]> {
  const records: AgentRecord[] = [];
  for (const session of await readdir(sessionsDir(env)).catch(() => [])) {
    const agents = sessionPaths(session, env).agents;
    for (const id of await readdir(agents).catch(() => [])) {
      const record = await shownRecord(session, id, env).catch(() => null);
      if (record && !record.closed && record.run?.holder) records.push(record);
    }
  }
  return records;
}

/**
 * Sends each runner a reload, and waits until each one's next logic fits
 * and answers. Returns the agents that did not, or null.
 */
async function reload(
  records: AgentRecord[],
  env: Env,
  fits: (record: AgentRecord) => boolean,
): Promise<string | null> {
  const name = (r: AgentRecord) => `${r.session}/${r.id}`;
  const deadline = Date.now() + HEALTH_MS;
  // The holder's socket takes each connection and keeps it waiting, so a
  // logic that hangs gives no answer and no error.
  const call = (record: AgentRecord, type: string) =>
    Promise.race([
      send(sessionPaths(record.session, env), record.id, { type }).catch(
        () => null,
      ),
      Bun.sleep(Math.max(0, deadline - Date.now())).then(() => null),
    ]);
  const waiting = new Map<string, AgentRecord>();
  for (const record of records) {
    if ((await call(record, "reload"))?.ok) {
      waiting.set(name(record), record);
    }
  }
  const failed = records.filter((r) => !waiting.has(name(r)));
  while (waiting.size > 0 && Date.now() < deadline) {
    for (const [key, old] of waiting) {
      const now = await shownRecord(old.session, old.id, env).catch(() => null);
      const moved = now && !now.closed && now.run?.pid !== old.run?.pid;
      if (!moved) continue;
      // A next logic that does not fit is the code that ran before, which
      // its holder went back to: this runner will not move.
      if (!fits(now)) {
        waiting.delete(key);
        failed.push(old);
        continue;
      }
      // That logic's answer: a caller that waited in the holder's socket
      // can get the answer of the logic that ran before.
      const answer = await call(old, "get");
      const record = answer?.record as AgentRecord | undefined;
      if (record?.run?.pid === now.run?.pid) waiting.delete(key);
    }
    await Bun.sleep(100);
  }
  const names = [...failed.map(name), ...waiting.keys()];
  return names.length > 0
    ? `these runners did not take the new logic: ${names.join(", ")}`
    : null;
}

/** The hashes of the logic's bundle, by commit. */
const hashes = new Map<string, string | null>();

/**
 * A hash of the bundle of the logic's code in the commit's snapshot, or
 * null for code that has none, such as the package's build. Minified, the
 * bundle names no folder, so equal code gives an equal hash.
 */
async function logicHash(code: string, env: Env): Promise<string | null> {
  const known = hashes.get(code);
  if (known !== undefined) return known;
  const entry = join(codeDir(env), code, "src", "runner", "runner.ts");
  let hash: string | null = null;
  if (/^[0-9a-f]{40}$/.test(code) && (await Bun.file(entry).exists())) {
    // Bun by name: a compiled ama runs no Bun commands.
    const command = ["bun", "build", entry, "--target=bun", "--minify"];
    const built = await tryRun(command, "/", env);
    if (built.code === 0) {
      hash = new Bun.CryptoHasher("sha256").update(built.bytes).digest("hex");
    }
  }
  hashes.set(code, hash);
  return hash;
}
