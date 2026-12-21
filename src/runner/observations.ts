import { extractCallCommands, SHELL_TOOLS } from "../conversation/commands.ts";
import {
  type Entry,
  markMerged,
  rewindRanges,
} from "../conversation/entries.ts";
import { pendingQuestion } from "../conversation/question.ts";
import { type Agent, branchReader, source } from "../conversation/read.ts";
import { blockPart } from "../view/agent-links.ts";
import { isNotice, readAgentMessages } from "../view/agent-messages.ts";
import { splitFiredPrompts } from "../view/waits.ts";
import type { AgentFacts } from "./facts.ts";

type Observations = Pick<AgentFacts, "actions" | "lastPrompt" | "lastMessage">;
type Call = Extract<Entry, { kind: "call" }>;

// The summary reader filters out tools. Read only complete lines in the
// newest file, using the stamp's path and size and the page's byte offsets.
export async function readObservations(
  agent: Agent,
  stamp: string,
  oldStamp: string | null,
  previous: AgentFacts | null,
): Promise<Observations> {
  const [path, size] = stamp.split("\n");
  const [oldPath, oldSize] = oldStamp?.split("\n") ?? [];
  const end = Number(size);
  if (!path || !Number.isSafeInteger(end)) return {};
  const start = Math.max(0, end - 128_000);
  const file = await source(agent, null);
  if (!file) return {};
  const part = file.parts.at(-1);
  if (part && part.path !== path) return {};
  const bytes = await Bun.file(path).slice(start, end).bytes();
  const read = await branchReader(file, file.base, null);
  const entries: Entry[] = [];
  const decoder = new TextDecoder();
  let pos = 0;
  while (pos < bytes.length) {
    const next = bytes.indexOf(10, pos);
    if (next < 0) break;
    if (!start || pos) {
      const at = (part?.start ?? 0) + start + pos;
      const line = decoder.decode(bytes.subarray(pos, next));
      entries.push(...(await read(at, line, next - pos)).entries);
    }
    pos = next + 1;
  }
  // A burst of output can push all the messages out of the window.
  // Keep only the compact facts, and only across growth of this file.
  const keep =
    start && path === oldPath && end >= Number(oldSize) ? previous : null;
  const facts = observations(entries, keep, file.format);
  // A switch changes page offsets by the size of earlier stints minus
  // imported history. Finding that boundary requires a full marker search.
  if (agent.conversation?.marker || agent.conversation?.earlier?.length) {
    if (facts.actions)
      facts.actions = facts.actions.map(({ at, text }) => ({ at, text }));
  }
  return facts;
}

function promptOrigin(entry: Extract<Entry, { kind: "prompt" }>) {
  if (isNotice(entry.text)) return;
  const { mine, fired } = splitFiredPrompts(entry.text);
  const messages = readAgentMessages(mine);
  if ((messages?.mine ?? mine).trim() || entry.images.length || entry.imageLine)
    return "user";
  if (messages) return "worker";
  if (fired) return "wait";
}

// Only a simple source basename from a structured edit path may leave
// the machine. Never copy a tool name, title, command or patch text.
function editLabel(args: unknown): string {
  if (!args || typeof args !== "object") return "File edit";
  const { path, file_path, Path, TargetFile, changes } = args as Record<
    string,
    unknown
  >;
  const file =
    path ??
    file_path ??
    Path ??
    TargetFile ??
    (changes && typeof changes === "object" ? Object.keys(changes)[0] : null);
  const name = typeof file === "string" ? file.split("/").at(-1) : null;
  return name &&
    /^[a-zA-Z][a-zA-Z0-9._-]{0,28}\.(?:tsx?|jsx?|rs|go|py|css|html|nix|md|org)$/.test(
      name,
    ) &&
    !/secret|token|password|credential|private/i.test(name)
    ? `Edit of ${name}`
    : "File edit";
}

// The stats reader handles quoting, wrappers and shell syntax. Its command
// keys can contain user input, so use them only to choose a fixed label.
function commandLabel(call: Call): string {
  const commands = extractCallCommands(call);
  const [key] = commands;
  if (!key) return call.tool === "exec" ? "Script" : "Command";
  if (commands.length > 1) return "Command sequence";
  if (/^(?:(?:just|bun|cargo|npm|pnpm|yarn|go) test|pytest)$/.test(key))
    return "Test command";
  if (
    /^(?:just|bun|cargo|nix|go|yarn|pnpm) build$/.test(key) ||
    (key === "npm run" && /^npm run build(?:\s|$)/.test(call.input.trimStart()))
  )
    return "Build command";
  if (/^(?:just|cargo) check$/.test(key)) return "Code check";
  if (key === "git commit") return "Commit command";
  if (/^git (?:diff|show|log|status)$/.test(key)) return "Git inspection";
  if (/^(?:rg|grep|git grep|find|fd)$/.test(key)) return "Search";
  if (/^(?:cat|head|tail|less)$/.test(key)) return "File inspection";
  return "Command";
}

function action(call: Call): string {
  if (SHELL_TOOLS.has(call.tool) || call.tool === "exec")
    return commandLabel(call);
  switch (call.tool.toLowerCase()) {
    case "edit":
    case "write":
    case "patch":
    case "apply_patch":
    case "write_file":
    case "edit_file":
    case "replace_file_content":
      return editLabel(call.arguments);
    case "grep_search":
    case "find_by_name":
    case "list_dir":
    case "web_search":
    case "grep":
    case "glob":
      return "Search";
    case "read_file":
    case "view_file":
    case "read":
      return "File read";
    case "taskcreate":
    case "taskupdate":
    case "update_steps":
    case "update_plan":
      return "Task update";
    case "manage_task": {
      const args = call.arguments;
      if (args && typeof args === "object" && "Action" in args) {
        if (args.Action === "status") return "Task status check";
        if (args.Action === "kill") return "Task stop";
      }
      return "Background task action";
    }
    case "spawn_agent":
      return "Worker launch";
    case "wait_agent":
      return "Worker wait";
    default:
      return "Tool";
  }
}

export function observations(
  entries: Entry[],
  previous: Observations | null = null,
  format = "",
): Observations {
  const facts: Observations = {};
  const ranges = rewindRanges(entries);
  const calls = new Map<string, Call>();
  const actions = new Map<string, NonNullable<AgentFacts["actions"]>[number]>();
  if (previous && !ranges.length) {
    if (previous.lastPrompt) facts.lastPrompt = previous.lastPrompt;
    if (previous.lastMessage) facts.lastMessage = previous.lastMessage;
    for (const a of previous.actions ?? [])
      actions.set(a.block ?? `${a.at} ${a.text}`, a);
  }
  for (const entry of markMerged(entries)) {
    if (
      entry.merged ||
      ranges.some((r) => r.after < entry.at && entry.at < r.at)
    )
      continue;
    const at = Date.parse(entry.time ?? "");
    if (entry.kind === "call") {
      if (entry.byUser) continue;
      calls.set(entry.id, entry);
    }
    if (!Number.isFinite(at)) continue;
    if (
      (entry.kind === "reply" && entry.text.trim()) ||
      (entry.kind === "call" && pendingQuestion(format, [entry]))
    ) {
      facts.lastMessage = Math.max(facts.lastMessage ?? at, at);
    } else if (entry.kind === "prompt") {
      const origin = promptOrigin(entry);
      if (origin && (!facts.lastPrompt || at >= facts.lastPrompt.at))
        facts.lastPrompt = { at, origin };
    } else if (entry.kind === "call" || entry.kind === "result") {
      const call = calls.get(entry.id);
      if (!call) continue;
      const label = action(call);
      const block = blockPart(call);
      // A tool returning may only mean it started a background process.
      const status =
        entry.kind === "call"
          ? "requested"
          : entry.error
            ? "failed"
            : "returned";
      const text = `${label} ${status}`;
      // Prior facts may lack links after a harness switch.
      actions.delete(`${at} ${text}`);
      actions.set(block ?? entry.id, { at, text, block });
    }
  }
  if (actions.size)
    facts.actions = [...actions.values()].sort((a, b) => a.at - b.at).slice(-8);
  return facts;
}
