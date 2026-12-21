// A copy of an agent's conversation with the text of one prompt or reply
// changed, for the conversation page's block editor (src/server/edit-block.ts).
//
// Transcripts only grow (see entries.ts), so the edit never touches the
// agent's own files. It writes a copy under a new session ID next to them,
// on the agent's machine, and the agent's program then resumes the copy.
// The model reads its context from the copy, so it sees the new text.
// Live tests with each harness on 2026-11-17 found these rules:
//
// - Claude Code: the whole file as <new UUID>.jsonl in the same project
//   folder. Its file history goes along, so a later rewind can restore files.
// - Codex: the whole rollout chain as one flat file under today's folder of
//   the sessions folder in its config folder, with every thread ID of the chain replaced by the new
//   one. Each message is in the rollout twice: the item_completed line that
//   the page shows, and the response_item line that the model's context comes
//   from. Both change.
// - Pi: the whole file next to the old one, as <time>_<new ID>.jsonl, with a
//   new header that names the old file as its parent.
//
// The text changes only in the message's one text that equals the entry's
// text (replaceText).
//
// Limits: the old text stays in the copy's bookkeeping lines, such as
// Claude's last-prompt and ai-title, and in later replies that quote it.
// Claude's subagent transcripts stay in the old session's folder, so the
// copy's page lists no subagents from before the edit. Each edit copies the
// whole transcript, which takes a few seconds for one of hundreds of MB.

import type { Entry } from "./entries.ts";
import {
  type Agent,
  configFolder,
  ENTRY_BYTES,
  lineEntries,
  runScript,
  type Source,
  type Ssh,
  shellQuote,
  source,
  sourceScript,
  startsLine,
} from "./read.ts";

/** The formats whose conversations the dashboard edits. */
export const EDITS = ["claude", "codex", "pi", "antigravity"];

/** Why an edit cannot happen, in words for the page. */
export class EditRefused extends Error {}

/** JSON-safe result of writeEditedCopy, preserving EditRefused across `ama agent query`. */
export type EditCopyResult =
  | { ok: true; session: string }
  | { ok: false; refused: true; error: string };

/** Runs writeEditedCopy, turning EditRefused into a refusal object. */
export async function tryWriteEditedCopy(
  agent: Agent,
  ssh: Ssh,
  edit: { at: number; n: number; text: string },
): Promise<EditCopyResult> {
  try {
    return { ok: true, session: await writeEditedCopy(agent, ssh, edit) };
  } catch (err) {
    if (!(err instanceof EditRefused)) throw err;
    return { ok: false, refused: true, error: err.message };
  }
}

/**
 * The transcript line `line` with the text `old` of its prompt or reply
 * changed to `text`, or null when the line's message does not hold `old` as
 * exactly one of its texts. A message's texts are its string content and
 * its text blocks: message.content for Claude and Pi, and payload.content
 * or payload.item.content for Codex. Tool calls and the other fields stay as
 * they are. The text must be the whole of one such text, but for spaces at
 * its ends, which the parsers trim. So a text that the transcript keeps in a
 * wrapper, such as Claude's pasted content, cannot change. Claude keeps a
 * prompt that it got during a turn in attachment.prompt, and for the model
 * inside a system reminder in rendered[].content, which changes along, and
 * must hold the text once. Pi
 * signs a reply's text block: the signature goes, and Pi then sends the new
 * text without one.
 */
export function replaceText(
  line: string,
  old: string,
  text: string,
): string | null {
  if (!old.trim()) return null;
  const json = JSON.parse(line);
  const message = json.message ?? json.payload?.item ?? json.payload ?? {};
  const fields: [Record<string, unknown>, string][] = [];
  if (typeof message.content === "string") fields.push([message, "content"]);
  else if (Array.isArray(message.content))
    for (const block of message.content)
      if (typeof block?.text === "string") fields.push([block, "text"]);
  if (typeof json.attachment?.prompt === "string")
    fields.push([json.attachment, "prompt"]);
  const same = fields.filter(
    ([holder, key]) => String(holder[key]).trim() === old.trim(),
  );
  const [found] = same;
  if (!found || same.length > 1) return null;
  const [holder, key] = found;
  holder[key] = text;
  delete holder.textSignature;
  // The reminder's own words can hold a short text too: each mirror must
  // hold it once, at its place.
  for (const rendered of json.rendered ?? []) {
    const mirror = rendered?.content;
    if (typeof mirror !== "string") continue;
    const parts = mirror.split(old.trim());
    if (parts.length !== 2) return null;
    rendered.content = parts.join(text);
  }
  return JSON.stringify(json);
}

/** A line of the copy in place of the transcript's line at `at`, which is `bytes` long. */
type Replacement = { at: number; bytes: number; line: string };

/**
 * Writes the copy of the agent's conversation with the text of the prompt
 * or reply at `at` and `n` replaced by `text`, and returns the new session
 * as the program's resume takes it: Claude's session UUID, Codex's thread
 * ID, or the path of Pi's file. Throws EditRefused when the transcript does
 * not allow the edit.
 */
export async function writeEditedCopy(
  agent: Agent,
  ssh: Ssh,
  edit: { at: number; n: number; text: string },
): Promise<string> {
  const session = agent.conversation;
  const format = session?.agent ?? "";
  if (format === "antigravity") {
    throw new EditRefused(
      "Antigravity edits run on the agent's machine via ama agent edit-copy",
    );
  }
  const file = await source(agent, ssh);
  if (!session || !EDITS.includes(format) || !file)
    throw new EditRefused("The dashboard reads no transcript of this agent");
  const folder = configFolder(session);
  const entry = (await lineEntries(agent, ssh, edit.at))?.find(
    (e) => e.n === edit.n,
  );
  if (entry?.kind !== "prompt" && entry?.kind !== "reply")
    throw new EditRefused("The transcript holds no prompt or reply there");
  const [line = ""] = await readLines(file, ssh, [edit.at]);
  const replacements = [changed(entry, edit.at, line, edit.text)];
  if (format === "codex")
    replacements.push(...(await codexTwins(file, ssh, line, entry, edit.text)));

  const id = format === "claude" ? crypto.randomUUID() : Bun.randomUUIDv7();
  let target: string;
  let before = "";
  let filter = "cat";
  let after = "true";
  if (format === "claude") {
    target = `"$(dirname -- "$f")"/${id}.jsonl`;
    const old = session.value;
    // The file history of /rewind's "Restore code", by session.
    if (/^[0-9a-f-]{36}$/.test(old))
      after = `[ ! -d ${folder}/file-history/${old} ] || cp -R ${folder}/file-history/${old} ${folder}/file-history/${id}`;
  } else if (format === "codex") {
    target = `${folder}/sessions/"$(date +%Y/%m/%d/rollout-%Y-%m-%dT%H-%M-%S)-${id}.jsonl"`;
    // Each part's first line, its session_meta, names the part's thread.
    // The copy keeps only the first one. The thread IDs change in the ID
    // fields only, such as id, session_id, and thread_id, not in the text.
    before = `set --
for part in ${file.parts.map((p) => shellQuote(p.path)).join(" ")}; do
  thread=$(head -c ${ENTRY_BYTES} -- "$part" | head -n 1 | LC_ALL=C grep -o -E '"id":"[0-9a-f-]{36}"' | head -n 1 | cut -d '"' -f 4)
  [ -z "$thread" ] || set -- "$@" -e "s/\\"([a-z_]*id)\\":\\"$thread\\"/\\"\\1\\":\\"${id}\\"/g"
done`;
    filter = `sed -E -e '1!{/^\\{"timestamp":"[^"]*",("ordinal":[0-9]+,)?"type":"session_meta"/d;}' "$@"`;
  } else {
    const now = new Date().toISOString();
    target = `"$(dirname -- "$f")"/${now.replace(/[:.]/g, "-")}_${id}.jsonl`;
    const [header = ""] = await readLines(file, ssh, [0]);
    const fields = JSON.parse(header);
    replacements.push({
      at: 0,
      bytes: Buffer.byteLength(header),
      line: JSON.stringify({
        ...fields,
        id,
        timestamp: now,
        parentSession: session.value,
      }),
    });
  }

  const output = await runScript(
    `${sourceScript(file)}
umask 077
${before}
new=${target}
mkdir -p -- "$(dirname -- "$new")"
# lessismore: the status of each bytes pipeline is head's, so a failing
# tail goes unseen. Revisit when a copy comes out short.
{
${copyLines(file, replacements)}
} | ${filter} > "$new.part" && { ${after}; } && mv -- "$new.part" "$new" || {
  rm -f -- "$new.part"
  exit 3
}
printf '%s' "$new"`,
    ssh,
    undefined,
    "copying the transcript",
  );
  if (!output) throw new Error("the transcript went away");
  return format === "pi" ? output : id;
}

/** The replacement of the entry's own line. */
function changed(
  entry: Entry & { text: string },
  at: number,
  line: string,
  text: string,
): Replacement {
  const edited = replaceText(line, entry.text, text);
  if (!edited)
    throw new EditRefused(
      "The transcript keeps this text in another form, so the dashboard cannot change it",
    );
  return { at, bytes: Buffer.byteLength(line), line: edited };
}

/**
 * The response_item lines that hold a Codex message for the model: for a
 * reply the one with the item's ID, for a prompt the user message of its
 * turn with the prompt's text.
 */
async function codexTwins(
  file: Source,
  ssh: Ssh,
  line: string,
  entry: Entry & { text: string },
  text: string,
): Promise<Replacement[]> {
  const payload = JSON.parse(line).payload ?? {};
  const item = payload.item ?? {};
  const reply = item.type === "AgentMessage";
  const key = reply ? item.id : payload.turn_id;
  if (payload.type !== "item_completed" || typeof key !== "string")
    throw new EditRefused(
      "The dashboard edits only Codex rollouts of version 0.166 and later",
    );
  // Their byte ranges would point past the changed text.
  if (
    item.content?.some(
      (c: { text_elements?: unknown[] }) => c.text_elements?.length,
    )
  )
    throw new EditRefused(
      "The dashboard does not edit a Codex prompt with images or other attachments",
    );
  const needles = reply
    ? [`"id":"${key}"`]
    : [`"turn_id":"${key}"`, '"role":"user"'];
  const offsets = await grepOffsets(file, ssh, needles);
  const lines = await readLines(file, ssh, offsets);
  const twins = offsets.flatMap((at, i): Replacement[] => {
    const twin = lines[i] ?? "";
    const p = JSON.parse(twin).payload ?? {};
    // A turn holds Codex's own user messages too, such as AGENTS.md:
    // replaceText takes only the one whose text is the prompt's.
    const same = reply
      ? p.id === key
      : p.type === "message" && p.role === "user";
    const edited =
      same && twin !== line ? replaceText(twin, entry.text, text) : null;
    return edited ? [{ at, bytes: Buffer.byteLength(twin), line: edited }] : [];
  });
  if (!twins.length)
    throw new EditRefused(
      "Codex keeps no copy of this text for the model, so the edit would not reach it",
    );
  // A steer of the same text in the turn leaves no way to tell which is the prompt.
  if (twins.length > 1)
    throw new EditRefused(
      "Codex's turn holds this prompt twice, so the dashboard cannot tell which to change",
    );
  return twins;
}

/** The whole lines at `offsets`, which must each start a line. */
async function readLines(
  file: Source,
  ssh: Ssh,
  offsets: number[],
): Promise<string[]> {
  if (!offsets.length) return [];
  const output = await runScript(
    `${sourceScript(file)}
${offsets.map((at) => `${startsLine(at)} || exit 1\nbytes ${at} ${ENTRY_BYTES} | head -n 1`).join("\n")}`,
    ssh,
    undefined,
    "reading lines to edit",
  );
  const lines = output?.endsWith("\n") ? output.slice(0, -1).split("\n") : [];
  if (lines.length !== offsets.length)
    throw new EditRefused(
      "A line of the transcript is too large or not complete",
    );
  return lines;
}

/** The offsets of the lines in the copied part of the conversation that hold all `needles`. */
async function grepOffsets(
  file: Source,
  ssh: Ssh,
  needles: string[],
): Promise<number[]> {
  const [first = "", ...rest] = needles.map(shellQuote);
  const more = rest.map((n) => ` | LC_ALL=C grep -a -F -e ${n}`).join("");
  const output = await runScript(
    file.parts
      .map(
        (p) =>
          `LC_ALL=C grep -a -b -F -e ${first} -- ${shellQuote(p.path)}${more} | cut -d : -f 1 | sed 's/^/${p.start} /'`,
      )
      .join("\n"),
    ssh,
    undefined,
    "finding Codex twin lines",
  );
  const ranges = copied(file);
  return (output ?? "")
    .split("\n")
    .flatMap((row) => {
      const [start, offset] = row.split(" ").map(Number);
      return row ? [(start ?? 0) + (offset ?? 0)] : [];
    })
    .filter((at) => ranges.some((r) => holds(r, at)));
}

/** A byte range of the virtual transcript. Its end "$size" is the file's end when the copy starts. */
type Range = { start: number; end: number | "$size" };

const holds = (range: Range, at: number) =>
  range.start <= at && (range.end === "$size" || at < range.end);

/**
 * The byte ranges of the virtual transcript that the copy holds. A Codex
 * chain keeps each base file only up to the point where the next file
 * branched off, and a reset drops all before it. A single file is whole.
 */
function copied(file: Source): Range[] {
  if (!file.parts.length) return [{ start: 0, end: "$size" }];
  const from = Math.max(
    0,
    file.parts.findLastIndex((p) => p.after === -1),
  );
  const parts = file.parts.slice(from);
  return parts.map((p, i) => {
    const next = parts[i + 1]?.after;
    return {
      start: p.start,
      end: next === undefined ? p.start + p.size : next + 1,
    };
  });
}

/** The script lines that print the copied ranges, with the replacements in place of their lines. */
function copyLines(file: Source, replacements: Replacement[]): string {
  const ranges = copied(file);
  if (!replacements.every((r) => ranges.some((range) => holds(range, r.at))))
    throw new EditRefused(
      "A rewind dropped this entry, so the copy does not hold it",
    );
  const sorted = [...replacements].sort((a, b) => a.at - b.at);
  return ranges
    .flatMap((range) => {
      const lines: string[] = [];
      let cursor = range.start;
      for (const r of sorted.filter((r) => holds(range, r.at))) {
        lines.push(`bytes ${cursor} ${r.at - cursor}`);
        lines.push(`printf '%s\\n' ${shellQuote(r.line)}`);
        cursor = r.at + r.bytes + 1;
      }
      lines.push(`bytes ${cursor} $((${range.end} - ${cursor}))`);
      return lines;
    })
    .join("\n");
}
