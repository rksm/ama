// The live checks of the harnesses. Each real harness that the runners
// start, at the version that flake.lock pins (the input llm-agents), runs a
// few tiny turns through `ama agent`, as a systemd user unit. Each first
// takes a reload of the runner's logic and a close and a resume before its
// first prompt. Claude Code, Codex, and Pi run a reply and its transcript,
// a side question that stays out of it, a permission request (Claude Code
// and Codex), a stop, a resume that keeps the conversation, a branch at the
// first reply that keeps only the first turn, and a harness
// switch onto the next harness and back. After the switch, the next model
// names a word from before it, runs a command, and names a reply from
// before it after a resume. Then a clear goes on in a new conversation.
// Each of the three also takes a merge of turns with a tool call from a
// fork of its own, whose word the next prompt and a resume name, and a
// merge as a prompt, and branches before and after both. Antigravity takes
// the merge as a prompt and its branches too.
// Antigravity runs a reply and its transcript, a side question, a stop, a
// resume, a fork and a clear of it, a branch at the first reply, a rewind, an edit, and a switch away onto Claude Code; it
// runs with --dangerously-skip-permissions, and refuses switches onto it. Only a real harness shows a change of its protocol or of its
// transcript, and a switch writes a history in each harness's own format,
// so `just update-harnesses` runs these before an update goes live
// (AGENTS.md, "Updating the harnesses").
//
// Each harness runs through Robert's own wrapper of it, which holds his
// proxy settings, with the pinned binary in place of the installed one, and
// with a config folder of its own. The turns go to cheap models and cost a
// few cents. Run it with `just live-harnesses`. Its name keeps it out of
// `just test`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readTranscript } from "../src/ai/transcript.ts";
import { antigravityLife, codexLife } from "../src/conversation/cache.ts";
import { chainPage } from "../src/conversation/chain.ts";
import { markMerged } from "../src/conversation/entries.ts";
import { newestPage } from "../src/conversation/read.ts";
import {
  foldTurns,
  readWhole,
  splitRewinds,
} from "../src/conversation/turns.ts";
import type { AgentRecord } from "../src/runner/record.ts";
import { killUnit, runnerLives, SELF } from "../src/runner/units.ts";
import { agentOf } from "../src/server/records.ts";
import { command } from "./pinned.ts";

type Env = Record<string, string>;
type Harness = "claude" | "codex" | "pi";

/** Each harness's package in llm-agents, its cheap model, and the permission mode that asks. */
const HARNESSES: Record<
  Harness,
  { pkg: string; model: string[]; asks: string | null }
> = {
  claude: {
    pkg: "claude-code",
    model: ["--model", "haiku", "--effort", "low"],
    asks: "default",
  },
  codex: {
    pkg: "codex",
    model: ["--model", "gpt-6-luna", "--effort", "low"],
    asks: "read-only",
  },
  // Pi's settings name its model, and Pi has no permission modes.
  pi: { pkg: "pi", model: [], asks: null },
};

/** The harness that each harness's agent switches onto, so that each is the next one once. */
const NEXT: Record<Harness, Harness> = {
  claude: "codex",
  codex: "pi",
  pi: "claude",
};

/** A made-up word that only the conversation before the switch holds. */
const WORD = "quillmere";
/**
 * Asks for the model's own reply to the first prompt. The first prompt holds
 * WORD too, and a cheap model asked "which one word did you reply with"
 * named WORD in most of five runs.
 */
const FIRST_REPLY =
  "What did you reply to my first message? Not the codeword that it asked you to remember, but the one word that you replied with. Reply with that word only.";
/** A made-up word that only a file holds, which the next model reads. */
const FILE_WORD = "brindlewick";
/** A made-up word that Antigravity's rewind drops. */
const REWIND_WORD = "tanglewood";
/** A made-up word that Antigravity's edit replaces WORD with. */
const EDIT_WORD = "copperfinch";
/**
 * Made-up words that the Antigravity check's tool files hold, which each
 * switch must carry. Words, not tokens: Codex once redacted a value named
 * CLAUDE_TOKEN_8520 as a secret.
 */
const AGY_TOOL_WORD = "gorsemantle";
const CLAUDE_TOOL_WORD = "thistlecomb";
const CODEX_TOOL_WORD = "marrowfen";

const REPO = new URL("..", import.meta.url).pathname;
const session = `ama-test-${process.pid}-1`;
let root: string;
let env: Env;
/** The IDs of the agents that this run started, whose units it kills. */
const started: string[] = [];
/** Each harness's profile, which its agent starts with, on stdin. */
const profiles = {} as Record<Harness, object>;
/**
 * The profile that each harness's agent switches onto: the next harness's,
 * with a config folder of its own, since the next harness's agent runs in
 * its folder meanwhile.
 */
const nextProfiles = {} as Record<Harness, object>;
/** Antigravity's profile, with its own scratch --gemini-dir, and the profiles it switches onto. */
let agyProfile: object;
let agyClaudeProfile: object;
let agyCodexProfile: object;
let agyBackProfile: object;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ama-live-")));
  // The caller's own agent variables would make a parent or pick a session.
  const own = Object.entries(process.env).filter(
    ([key]) => !/^(AMA_|HERDR_)/.test(key),
  );
  env = {
    ...(Object.fromEntries(own) as Env),
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    AMA_SESSION: session,
    // No file: never Robert's config.yaml.
    AMA_CONFIG: join(root, "config.yaml"),
    AMA_WATCH_MS: "100",
  };
  await mkdir(join(root, "folder"));
  await ama([
    "workspace",
    "create",
    "--id",
    "w1",
    "--name",
    "live",
    "--folder",
    join(root, "folder"),
  ]);
  // An update of the harnesses fetches the new builds here.
  for (const harness of Object.keys(HARNESSES) as Harness[]) {
    const dir = join(root, harness);
    await mkdir(dir);
    profiles[harness] = {
      harness,
      name: harness,
      command: await command(HARNESSES[harness].pkg, harness, dir),
      args: [],
      env: await configFolder(harness, dir),
    };
  }
  for (const harness of Object.keys(HARNESSES) as Harness[]) {
    const dir = join(root, harness, "next");
    await mkdir(dir);
    nextProfiles[harness] = {
      ...profiles[NEXT[harness]],
      env: await configFolder(NEXT[harness], dir),
    };
  }
  const agyDir = join(root, "antigravity");
  const agyGemini = join(agyDir, "gemini");
  const agyBackGemini = join(agyDir, "gemini-back");
  const agyClaudeDir = join(agyDir, "next-claude");
  const agyCodexDir = join(agyDir, "next-codex");
  await mkdir(agyGemini, { recursive: true });
  await mkdir(agyBackGemini, { recursive: true });
  await mkdir(agyClaudeDir);
  await mkdir(agyCodexDir);
  const agyCmd = await command("antigravity-cli", "agy", agyDir);
  agyProfile = {
    harness: "antigravity",
    name: "antigravity",
    command: agyCmd,
    args: ["--gemini-dir", agyGemini, "--disable-telemetry"],
    env: {},
  };
  agyBackProfile = {
    harness: "antigravity",
    name: "antigravity-back",
    command: agyCmd,
    args: ["--gemini-dir", agyBackGemini, "--disable-telemetry"],
    env: {},
  };
  agyClaudeProfile = {
    ...profiles.claude,
    name: "agy-claude",
    env: await configFolder("claude", agyClaudeDir),
  };
  agyCodexProfile = {
    ...profiles.codex,
    name: "agy-codex",
    env: await configFolder("codex", agyCodexDir),
  };
  // Build the repo's pinned OmniSession package so systemd user units use it
  // even before a NixOS switch puts `omni` on the user's PATH.
  env.AMA_OMNI = join(await buildFlakePackage(".#omnisession"), "bin", "omni");
}, 600_000);

afterAll(async () => {
  for (const id of started) await killUnit(session, id, env).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** Runs ama in the check's session and returns its output. */
async function ama(args: string[], stdin = ""): Promise<string> {
  const child = Bun.spawn([...SELF, ...args], {
    env,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  // wait ends with 3 while the agent still works.
  if (code !== 0 && !(args[1] === "wait" && code === 3)) {
    // A refused request prints the runner's answer on stdout.
    throw new Error(`ama ${args.join(" ")}: ${err.trim()} ${out.trim()}`);
  }
  return out;
}

const record = async (id: string) =>
  JSON.parse(await ama(["agent", "get", id])) as AgentRecord;

/** The path of a package from this repo's flake, such as `.#omnisession`. */
async function buildFlakePackage(attr: string): Promise<string> {
  const build = Bun.spawn(
    ["nix", "build", "--no-link", "--print-out-paths", `${REPO}${attr}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
    build.exited,
  ]);
  if (code !== 0) throw new Error(`nix build ${attr}: ${err}`);
  return out.trim();
}

/** A config folder of the harness's own, with only what a turn needs. */
async function configFolder(harness: Harness, dir: string): Promise<Env> {
  const folder = join(dir, "config");
  await mkdir(folder);
  if (harness === "claude") return { CLAUDE_CONFIG_DIR: folder };
  if (harness === "codex") {
    // The wrapper names the provider; the folder only keeps the threads.
    await writeFile(join(folder, "config.toml"), "");
    return { CODEX_HOME: folder };
  }
  // Pi's login and models, and its default model, without the extensions
  // and the packages of Robert's settings.
  const pi = join(homedir(), ".pi", "agent");
  for (const file of ["auth.json", "models-store.json"]) {
    await copyFile(join(pi, file), join(folder, file)).catch(() => {});
  }
  const settings = JSON.parse(
    await readFile(join(pi, "settings.json"), "utf8"),
  );
  await writeFile(
    join(folder, "settings.json"),
    JSON.stringify({
      defaultProvider: settings.defaultProvider,
      defaultModel: settings.defaultModel,
    }),
  );
  return { PI_CODING_AGENT_DIR: folder };
}

/** Waits until the agent's turn is over or it waits on a request, and returns its record. */
async function settle(id: string, seconds = 120): Promise<AgentRecord> {
  await ama(["agent", "wait", id, "--timeout", String(seconds)]);
  return record(id);
}

/** Reloads the agent's logic, and returns its record once the next logic runs it or the agent closed. */
async function reload(id: string): Promise<AgentRecord> {
  const before = await record(id);
  await ama(["agent", "reload", id]);
  for (let i = 0; i < 300; i++) {
    const now = await record(id);
    if (now.closed || now.run?.pid !== before.run?.pid) return now;
    await Bun.sleep(100);
  }
  throw new Error(`no next logic took the agent ${id}`);
}

/** Closes an agent, waits for its runner unit to exit, and resumes it in a fresh process. */
async function closeAndResume(id: string): Promise<void> {
  await ama(["agent", "close", id]);
  for (let i = 0; i < 100 && (await runnerLives(session, id, env)); i++) {
    await Bun.sleep(50);
  }
  await ama(["agent", "resume", id]);
}

/**
 * Reloads the agent's logic and then closes and resumes it, both before its
 * first prompt, so that the harness has written no conversation yet. Codex
 * writes its rollout only with the first turn.
 */
async function beforeFirstPrompt(id: string): Promise<void> {
  expect((await settle(id)).activity).toBe("idle");
  expect((await reload(id)).closed).toBeNull();
  await closeAndResume(id);
}

/**
 * Starts a new conversation with the harness's own command, and checks that
 * the next prompt goes into it, on the same model: the new transcript holds
 * that prompt, and not the codeword of the old conversation.
 */
async function checkClear(id: string): Promise<void> {
  const before = await settle(id);
  const old = before.conversation?.value;
  await ama(
    ["agent", "call", id],
    JSON.stringify({ type: "clear", conversation: old }),
  );
  // Claude names the new conversation in its /clear's turn.
  let now = await record(id);
  for (let i = 0; i < 300; i++) {
    if (now.conversation?.value !== old && now.activity === "idle") break;
    await Bun.sleep(100);
    now = await record(id);
  }
  expect(now.conversation?.value).not.toBe(old);
  expect(now.model).toBe(before.model);
  await ama(["agent", "prompt", id], "Reply with exactly one word: fresh");
  now = await settle(id);
  expect(now.activity).toBe("idle");
  expect((await ama(["agent", "read", id])).toLowerCase()).toContain("fresh");
  const { excerpt } = await readTranscript(agentOf(now), null);
  expect(excerpt).toContain("Reply with exactly one word: fresh");
  expect(excerpt).not.toContain(WORD);
}

/**
 * Starts a branch of the agent at its first reply, which keeps only the
 * first turn (BRIEF.org, "Branches"): the branch's model names WORD, and its
 * conversation holds the first prompt and its own, and no later prompt of
 * the agent's.
 */
async function checkBranch(id: string, branchId: string) {
  const parent = await record(id);
  const whole = await readWhole((before) =>
    chainPage(agentOf(parent), null, before),
  );
  const reply = whole?.entries.find((e) => e.kind === "reply");
  expect(reply).toBeDefined();
  started.push(branchId);
  await ama([
    "agent",
    "start",
    "--id",
    branchId,
    "--workspace",
    "w1",
    "--branch-of",
    id,
    "--at",
    String(reply?.at),
  ]);
  const branched = await record(branchId);
  expect(branched.branch).toEqual({ parent: id, turns: 1, told: false });
  expect(branched.conversation?.value).not.toBe(parent.conversation?.value);
  // Before its first prompt, the branch's page shows the kept turn only,
  // not the parent's turns after it.
  const kept = await readWhole((before) =>
    chainPage(agentOf(branched), null, before),
  );
  expect(
    (kept?.entries ?? []).filter((e) => e.kind === "prompt" && !e.absorbed),
  ).toHaveLength(1);
  await ama(
    ["agent", "prompt", branchId],
    "Without running any tool: which made-up codeword did my first message ask you to remember? Reply with that word only.",
  );
  const now = await settle(branchId);
  expect(now.activity).toBe("idle");
  // The prompt went with the marker of the branch's start before it.
  expect(now.branch?.told).toBe(true);
  expect((await ama(["agent", "read", branchId])).toLowerCase()).toContain(
    WORD,
  );
  const own = await readWhole((before) =>
    chainPage(agentOf(now), null, before),
  );
  const prompts = (own?.entries ?? []).flatMap((e) =>
    e.kind === "prompt" && !e.absorbed ? [e.text] : [],
  );
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain(WORD);
  // The reader gives the branch's prompt as it was typed, without the marker.
  expect(prompts[1]).toStartWith("Without running any tool: which made-up");
  await ama(["agent", "close", branchId]);
}

/** The turns and merges of the agent's conversation, as the family reads them. */
async function turnsOf(id: string) {
  const now = await record(id);
  const whole = await readWhole((before) =>
    chainPage(agentOf(now), null, before),
  );
  const { active } = splitRewinds(
    whole ?? { entries: [], usage: [] },
    now.conversation?.rewind?.prompt,
  );
  return foldTurns(active.entries);
}

/**
 * Starts a branch of the agent at the last reply of its turn `turn`, and
 * prompts it. Answers the branch's turns and merges, and its reply.
 */
async function branchAfter(
  id: string,
  branchId: string,
  turn: number,
  prompt = "Reply with exactly one word: ok",
) {
  const reply = (await turnsOf(id)).turns[turn - 1]?.replies.at(-1);
  expect(reply).toBeDefined();
  started.push(branchId);
  await ama([
    "agent",
    "start",
    "--id",
    branchId,
    "--workspace",
    "w1",
    "--branch-of",
    id,
    "--at",
    String(reply?.at),
  ]);
  expect((await record(branchId)).branch).toEqual({
    parent: id,
    turns: turn,
    told: false,
  });
  await ama(["agent", "prompt", branchId], prompt);
  expect((await settle(branchId)).activity).toBe("idle");
  const read = (await ama(["agent", "read", branchId])).toLowerCase();
  const { turns, merges } = await turnsOf(branchId);
  await ama(["agent", "close", branchId]);
  return { turns, merges: merges.map((m) => m.entry.merge.id), read };
}

/**
 * Merges a message from `source` into the agent, a merge as a prompt and so
 * a turn of its own (BRIEF.org, "Branches"), and one more turn after it. A
 * branch that leaves before the merge holds no merge, and one that leaves
 * after it holds the merge and no later turn.
 */
async function checkMergeAsPrompt(id: string, source: string) {
  const merged = JSON.parse(
    await ama([
      "agent",
      "merge",
      id,
      source,
      "--from",
      "0",
      "--way",
      "message",
      "--text",
      "Nothing new here. Reply with exactly one word: noted",
    ]),
  );
  expect(merged).toMatchObject({ ok: true, as: "prompt" });
  expect((await settle(id)).activity).toBe("idle");
  await ama(["agent", "prompt", id], "Reply with exactly one word: done");
  expect((await settle(id)).activity).toBe("idle");
  const { turns } = await turnsOf(id);
  const m =
    turns.findIndex(
      (t) => t.prompt.kind === "divider" && t.prompt.merge.id === merged.merge,
    ) + 1;
  expect(m).toBeGreaterThan(1);
  expect(turns).toHaveLength(m + 1);

  const before = await branchAfter(id, `${id}-m1`, m - 1);
  expect(before.turns).toHaveLength(m);
  expect(before.merges).not.toContain(merged.merge);
  const after = await branchAfter(id, `${id}-m2`, m);
  expect(after.turns).toHaveLength(m + 1);
  expect(after.turns[m - 1]?.prompt.kind).toBe("divider");
  expect(after.merges).toContain(merged.merge);
  expect(after.turns.some((t) => t.prompt.text.includes("done"))).toBe(false);
}

/** Answers the agent's oldest request with its option that allows. */
async function allow(id: string, request: AgentRecord["requests"][number]) {
  const options = request.question.questions[0]?.options ?? [];
  const at = options.findIndex((o) => /^(allow|yes)/i.test(o.label));
  expect(at).toBeGreaterThanOrEqual(0);
  await ama(["agent", "answer", id, String(at + 1)]);
}

for (const harness of Object.keys(HARNESSES) as Harness[]) {
  const next = NEXT[harness];
  test.concurrent(`${harness}: a reload and a resume before the first prompt, a reply and its transcript, a side question, a permission request, a stop, a resume that keeps the conversation, a branch at the first reply, a switch onto ${next} and back, and a clear`, async () => {
    const id = `live-${harness}`;
    const folder = join(root, harness, "folder");
    await mkdir(folder);
    const { asks, model } = HARNESSES[harness];
    started.push(id);
    await ama(
      [
        "agent",
        "start",
        "--id",
        id,
        "--profile",
        "-",
        "--folder",
        folder,
        "--workspace",
        "w1",
        ...model,
        ...(asks ? ["--permission-mode", asks] : []),
      ],
      JSON.stringify(profiles[harness]),
    );
    await beforeFirstPrompt(id);

    // A reply, and the transcript that the dashboard reads for it.
    await ama(
      ["agent", "prompt", id],
      `Remember the made-up codeword ${WORD} for later. Reply with exactly one word: pong`,
    );
    let now = await settle(id);
    expect(now.activity).toBe("idle");
    if (harness === "codex") {
      expect(now.cache?.prompt).toBeGreaterThan(0);
      expect(now.cache?.read).toBeGreaterThanOrEqual(0);
      expect(now.cache?.life).toBe(codexLife(now.model));
      expect(now.cache?.estimated).toBe(true);
    }
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain("pong");
    const { excerpt } = await readTranscript(agentOf(now), null);
    expect(excerpt).toContain("Reply with exactly one word: pong");
    expect(excerpt?.toLowerCase()).toContain("pong");

    // A side question sees the conversation, and stays out of it.
    const side = await ama(
      ["agent", "side", id],
      "Which one word did you reply with? Reply with that word only.",
    );
    expect(side.toLowerCase()).toContain("pong");
    const after = await readTranscript(agentOf(await settle(id)), null);
    expect(after.excerpt).not.toContain("Which one word did you reply with?");

    // A command that writes, so that the switch hands on a tool call. Where
    // the harness asks first, it runs once allowed. Codex's cheap model often
    // stops when its read-only sandbox blocks the command, instead of asking
    // to run it outside, so the prompt asks for that outright.
    await ama(
      ["agent", "prompt", id],
      asks
        ? "Run the shell command `touch live-check.txt` in the current folder, outside the sandbox with escalated permissions. Do nothing else."
        : "Run the shell command `touch live-check.txt` in the current folder. Do nothing else.",
    );
    now = await settle(id);
    if (asks) {
      expect(now.requests.length).toBeGreaterThan(0);
      for (let i = 0; i < 3 && now.requests[0]; i++) {
        await allow(id, now.requests[0]);
        now = await settle(id);
      }
    }
    expect(now.activity).toBe("idle");
    expect(await Bun.file(join(folder, "live-check.txt")).exists()).toBe(true);

    // A stop ends a long reply.
    await ama(
      ["agent", "prompt", id],
      "Write the numbers from 1 to 3000, one per line, and nothing else.",
    );
    now = await settle(id, 3);
    if (now.activity === "working") {
      await ama(["agent", "stop", id]);
      now = await settle(id, 30);
    }
    expect(now.activity).toBe("idle");

    // A resume keeps the conversation.
    await ama(["agent", "close", id]);
    await ama(["agent", "resume", id]);
    await ama(["agent", "prompt", id], FIRST_REPLY);
    now = await settle(id);
    expect(now.activity).toBe("idle");
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain("pong");

    await checkBranch(id, `${id}-b`);

    // A harness switch: the next harness starts from a history that the
    // switch writes in its format. A broken history starts without an
    // error, so only the next model can tell, by the word.
    await ama(
      ["agent", "harness", id, "--profile", "-", ...HARNESSES[next].model],
      JSON.stringify(nextProfiles[harness]),
    );
    expect((await record(id)).harness).toBe(next);
    await ama(
      ["agent", "prompt", id],
      "Without running any tool: which made-up codeword did my first message ask you to remember? Reply with that word only.",
    );
    now = await settle(id);
    expect(now.activity).toBe("idle");
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain(WORD);

    // The next model reads a file with one of its own tools: only the file
    // holds its word. A profile on stdin names no mode, so this command only reads.
    await writeFile(join(folder, "switch-check.txt"), `${FILE_WORD}\n`);
    await ama(
      ["agent", "prompt", id],
      "Run the shell command `cat switch-check.txt` in the current folder with your shell tool, and reply with the word that it prints only.",
    );
    now = await settle(id);
    expect(now.activity).toBe("idle");
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain(
      FILE_WORD,
    );

    // A resume keeps the written history: only that holds the reply "pong",
    // which the next model never wrote.
    await ama(["agent", "close", id]);
    await ama(["agent", "resume", id]);
    await ama(
      ["agent", "prompt", id],
      `Without running any tool: ${FIRST_REPLY}`,
    );
    now = await settle(id);
    expect(now.activity).toBe("idle");
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain("pong");

    // And back onto the first harness, so that the three tests switch each
    // harness onto each other once.
    await ama(
      ["agent", "harness", id, "--profile", "-", ...model],
      JSON.stringify(profiles[harness]),
    );
    expect((await record(id)).harness).toBe(harness);
    await ama(
      ["agent", "prompt", id],
      "Without running any tool: which made-up codeword did my first message ask you to remember? Reply with that word only.",
    );
    now = await settle(id);
    expect(now.activity).toBe("idle");
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain(WORD);

    // A clear goes on in a new conversation.
    await checkClear(id);
    await ama(["agent", "close", id]);
  }, 600_000);
}

/** A made-up word that only the merged turns hold (BRIEF.org, "Merges"). */
const MERGE_WORD = "sorrelgate";

for (const harness of Object.keys(HARNESSES) as Harness[]) {
  test.concurrent(`${harness}: a merge of turns with a tool call from a fork, which the next prompt and a resume read`, async () => {
    const id = `live-merge-${harness}`;
    const branch = `${id}-b`;
    const folder = join(root, harness, "merge");
    await mkdir(folder);
    const { model } = HARNESSES[harness];
    started.push(id, branch);
    await ama(
      [
        "agent",
        "start",
        "--id",
        id,
        "--profile",
        "-",
        "--folder",
        folder,
        "--workspace",
        "w1",
        ...model,
      ],
      JSON.stringify(profiles[harness]),
    );
    await ama(["agent", "prompt", id], "Reply with exactly one word: pong");
    let now = await settle(id);
    expect(now.activity).toBe("idle");

    // A branch reads a word from a file, which then goes, so that only the
    // branch's turns hold it.
    await ama(
      ["agent", "start", "--json"],
      JSON.stringify({
        id: branch,
        profile: profiles[harness],
        folder,
        workspace: "w1",
        fork: now.conversation,
        // The cheap model, as --model and --effort give it to the target.
        ...Object.fromEntries(
          model.flatMap((word, i) =>
            word.startsWith("--") ? [[word.slice(2), model[i + 1]]] : [],
          ),
        ),
      }),
    );
    expect((await settle(branch)).activity).toBe("idle");
    // Claude Code writes a fork's transcript only at its first prompt, so
    // the plan names the branch's end after a turn of its own.
    await ama(["agent", "prompt", branch], "Reply with exactly one word: ping");
    expect((await settle(branch)).activity).toBe("idle");
    const before = JSON.parse(
      await ama(["agent", "merge-plan", id, branch, "--from", "0"]),
    );
    await writeFile(join(folder, "merge-check.txt"), `${MERGE_WORD}\n`);
    await ama(
      ["agent", "prompt", branch],
      "Run the shell command `cat merge-check.txt` in the current folder with your shell tool, and reply with the word that it prints only.",
    );
    expect((await settle(branch)).activity).toBe("idle");
    expect((await ama(["agent", "read", branch])).toLowerCase()).toContain(
      MERGE_WORD,
    );
    await rm(join(folder, "merge-check.txt"));

    // The merge brings the branch's turn since the plan above, with its
    // tool call, and starts no turn.
    const plan = JSON.parse(
      await ama([
        "agent",
        "merge-plan",
        id,
        branch,
        "--from",
        String(before.upto),
      ]),
    );
    expect(plan.turns.prompts).toBe(1);
    expect(plan.turns.calls).toBeGreaterThan(0);
    expect(plan.as).toBe("history");
    const merged = JSON.parse(
      await ama([
        "agent",
        "merge",
        id,
        branch,
        "--way",
        "turns",
        "--from",
        String(before.upto),
        "--close-source",
      ]),
    );
    expect(merged).toMatchObject({ ok: true, as: "history", queued: false });
    now = await record(id);
    expect(now.turns).toBe(1);
    const page = await chainPage(agentOf(now), null, null);
    const entries = markMerged(page?.entries ?? []);
    const opening = entries.findIndex(
      (e) => e.kind === "divider" && e.merge?.id === merged.merge,
    );
    expect(opening).toBeGreaterThanOrEqual(0);
    const inside = entries.filter((e) => e.merged === merged.merge);
    expect(inside.map((e) => e.kind)).toContain("prompt");
    expect(inside.map((e) => e.kind)).toContain("call");
    expect(
      inside.some(
        (e) => e.kind === "reply" && e.text.toLowerCase().includes(MERGE_WORD),
      ),
    ).toBe(true);

    const ask =
      "Without running any tool: which made-up word did the merged branch read from a file? Reply with that word only.";
    await ama(["agent", "prompt", id], ask);
    now = await settle(id);
    expect(now.activity).toBe("idle");
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain(
      MERGE_WORD,
    );

    // A resume keeps the merged turns.
    await closeAndResume(id);
    await ama(["agent", "prompt", id], ask);
    now = await settle(id);
    expect(now.activity).toBe("idle");
    expect((await ama(["agent", "read", id])).toLowerCase()).toContain(
      MERGE_WORD,
    );

    // A branch leaves before or after a merge as a prompt, and a branch at
    // the turn before the merge of turns keeps it with that turn, except in
    // Codex, whose fork ends with the kept turn's own items.
    await checkMergeAsPrompt(id, branch);
    const kept = await branchAfter(id, `${id}-h`, 1, ask);
    if (harness === "codex") {
      expect(kept.merges).not.toContain(merged.merge);
      expect(kept.read).not.toContain(MERGE_WORD);
    } else {
      expect(kept.merges).toContain(merged.merge);
      expect(kept.read).toContain(MERGE_WORD);
    }
    await ama(["agent", "close", id]);
  }, 600_000);
}

test.concurrent("antigravity: lifecycle, rewind, edit, and OmniSession switches with Claude Code and Codex", async () => {
  const id = "live-agy";
  const forkId = "live-agy-f";
  const folder = join(root, "antigravity", "folder");
  await mkdir(folder);
  started.push(id);
  await ama(
    [
      "agent",
      "start",
      "--id",
      id,
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
      "--model",
      "gemini-3.8-flash",
    ],
    JSON.stringify(agyProfile),
  );
  await beforeFirstPrompt(id);

  // A reply, and the transcript that the dashboard reads for it.
  await ama(
    ["agent", "prompt", id],
    `Remember the made-up codeword ${WORD} for later. Reply with exactly one word: pong`,
  );
  let now = await settle(id);
  expect(now.activity).toBe("idle");
  expect((await ama(["agent", "read", id])).toLowerCase()).toContain("pong");
  const expectedAgyLife = antigravityLife(now.model);
  expect(now.cache?.prompt).toBeGreaterThan(0);
  expect(now.cache?.read).toBeGreaterThanOrEqual(0);
  expect(now.cache?.life).toBe(expectedAgyLife);
  expect(now.cache?.estimated).toBe(
    expectedAgyLife !== null ? true : undefined,
  );
  const firstCacheAt = now.cache?.at ?? 0;
  const { excerpt } = await readTranscript(agentOf(now), null);
  expect(excerpt).toContain("Reply with exactly one word: pong");
  expect(excerpt?.toLowerCase()).toContain("pong");

  // A side question sees the conversation, and stays out of it. Its copy of
  // the conversation goes away with its answer.
  const side = await ama(
    ["agent", "side", id],
    "Which one word did you reply with? Reply with that word only.",
  );
  expect(side.toLowerCase()).toContain("pong");
  const after = await readTranscript(agentOf(await settle(id)), null);
  expect(after.excerpt).not.toContain("Which one word did you reply with?");
  const data = await readdir(join(root, "antigravity", "gemini", "ama", id));
  expect(data.filter((f) => f.startsWith("side-"))).toEqual([]);

  // A stop ends a long reply.
  await ama(
    ["agent", "prompt", id],
    "Write the numbers from 1 to 3000, one per line, and nothing else.",
  );
  now = await settle(id, 3);
  if (now.activity === "working") {
    await ama(["agent", "stop", id]);
    now = await settle(id, 30);
  }
  expect(now.activity).toBe("idle");

  // A resume keeps the conversation.
  await ama(["agent", "close", id]);
  await ama(["agent", "resume", id]);
  await ama(["agent", "prompt", id], FIRST_REPLY);
  now = await settle(id);
  expect(now.activity).toBe("idle");
  const resumedReply = (await ama(["agent", "read", id])).toLowerCase();
  expect(resumedReply).toContain("pong");
  // The edit below relies on no reply of the agent's naming WORD.
  expect(resumedReply).not.toContain(WORD);

  // A fork copies the SQLite store and transcript into its own data folder.
  started.push(forkId);
  await ama(
    ["agent", "start", "--json"],
    JSON.stringify({
      id: forkId,
      profile: agyProfile,
      folder,
      workspace: "w1",
      model: "gemini-3.8-flash",
      fork: now.conversation,
    }),
  );
  const forked = await record(forkId);
  expect(forked.conversation?.value).toBeTruthy();
  expect(forked.conversation?.value).not.toBe(now.conversation?.value);
  await ama(
    ["agent", "prompt", forkId],
    "Without running any tool: which made-up codeword did my first message ask you to remember? Reply with that word only.",
  );
  const forkedNow = await settle(forkId);
  expect(forkedNow.activity).toBe("idle");
  expect((await ama(["agent", "read", forkId])).toLowerCase()).toContain(WORD);
  // A clear goes on in a new conversation. The fork's, since the switch
  // below needs the agent's own.
  await checkClear(forkId);
  await ama(["agent", "close", forkId]);
  await checkBranch(id, "live-agy-b");
  await checkMergeAsPrompt(id, "live-agy-b");

  // An edit copies the conversation, rewrites prompt 0 in SQLite and the
  // transcript, and switches the agent onto the copy. It keeps every later
  // turn, so it comes before any reply of the agent's names WORD: the model
  // would take the codeword from such a reply.
  const beforeEdit = await newestPage(agentOf(now), null);
  const firstPrompt = beforeEdit?.entries.find(
    (e) => e.kind === "prompt" && e.text.includes(WORD),
  );
  expect(firstPrompt).toBeDefined();
  const own = now.conversation;
  expect(own).toBeDefined();
  const edited = JSON.parse(
    await ama(
      ["agent", "edit-copy"],
      JSON.stringify({
        configDir: own?.configDir,
        session: own?.value,
        at: firstPrompt?.at,
        n: firstPrompt?.n,
        text: `Remember the made-up codeword ${EDIT_WORD} for later. Reply with exactly one word: pong`,
      }),
    ),
  ) as { ok: boolean; session?: string };
  expect(edited.ok).toBe(true);
  expect(edited.session).toBeTruthy();
  if (!own || !edited.session) throw new Error("expected edited conversation");
  await ama(
    ["agent", "call", id],
    JSON.stringify({
      type: "switch",
      conversation: own.value,
      to: {
        source: own.source,
        agent: own.agent,
        kind: own.kind,
        value: edited.session,
        configDir: own.configDir,
      },
    }),
  );
  expect((await record(id)).conversation?.value).toBe(edited.session);
  await ama(
    ["agent", "prompt", id],
    "Without running any tool: which made-up codeword did my first message ask you to remember? Reply with that word only.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  const afterEditReply = (await ama(["agent", "read", id])).toLowerCase();
  expect(afterEditReply).toContain(EDIT_WORD);
  expect(afterEditReply).not.toContain(WORD);

  // A rewind cuts SQLite in place and restarts agy acp so the next prompt
  // forgets the dropped turn and keeps the earlier one: here in the edited
  // copy.
  await ama(
    ["agent", "prompt", id],
    `Remember the second made-up codeword ${REWIND_WORD} for later. Reply with exactly one word: noted`,
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  expect((await ama(["agent", "read", id])).toLowerCase()).toContain("noted");
  const beforeRewind = await newestPage(agentOf(now), null);
  const rewindEntry = beforeRewind?.entries.find(
    (e) => e.kind === "prompt" && e.text.includes(REWIND_WORD),
  );
  const rewindPromptId =
    rewindEntry?.kind === "prompt" ? rewindEntry.id : undefined;
  expect(rewindPromptId).toBeTruthy();
  await ama(
    ["agent", "call", id],
    JSON.stringify({
      type: "rewind",
      conversation: now.conversation?.value,
      prompt: rewindPromptId,
      files: false,
    }),
  );
  expect((await record(id)).conversation?.rewind?.prompt).toBe(rewindPromptId);
  await ama(
    ["agent", "prompt", id],
    "Without running any tool: list every made-up codeword I asked you to remember in this conversation, separated by spaces.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  const afterRewindReply = (await ama(["agent", "read", id])).toLowerCase();
  expect(afterRewindReply).toContain(EDIT_WORD);
  expect(afterRewindReply).not.toContain(REWIND_WORD);
  const afterRewindPage = await newestPage(agentOf(now), null);
  expect(afterRewindPage?.entries.some((e) => e.kind === "rewind")).toBe(true);

  // Run a shell command in Antigravity so the switch carries tool history too.
  await writeFile(join(folder, "agy-tool.txt"), `${AGY_TOOL_WORD}\n`);
  await ama(
    ["agent", "prompt", id],
    "Run the shell command `cat agy-tool.txt` in the current folder and reply with the word it prints only.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  expect((await ama(["agent", "read", id])).toLowerCase()).toContain(
    AGY_TOOL_WORD,
  );
  expect(now.cache?.prompt).toBeGreaterThan(0);
  expect(now.cache?.life).toBe(expectedAgyLife);
  expect(now.cache?.at).toBeGreaterThan(firstCacheAt);

  // Detect if a newer agy adds native cache tokens or a proper cache TTL/life
  // field over ACP or in transcript_full.jsonl (docs/antigravity/SHORTCOMINGS.org, item 14).
  const agyLogLines = (
    await readFile(
      join(root, "state", "sessions", session, "agents", id, "runner.log"),
      "utf8",
    )
  ).split("\n");
  const nativeUsageHits = agyLogLines.filter((l) =>
    l.includes("usage_update carries cache fields"),
  );
  if (nativeUsageHits.length > 0) {
    throw new Error(
      [
        "Antigravity's ACP usage_update now reports cache token fields:",
        ...nativeUsageHits.map((l) => `  ${l}`),
        "What to do:",
        '  1. Update src/runner/antigravity.ts (case "usage_update") to emit cache events directly from ACP instead of reading transcript_full.jsonl.',
        "  2. Remove readAntigravityCacheCall from src/conversation/antigravity-store.ts if unused.",
        "  3. Update docs/antigravity/SHORTCOMINGS.org (item 14), BRIEF.org, HARNESS-FEATURE-MATRIX.md, and this check in test/live-harnesses.ts.",
      ].join("\n"),
    );
  }

  const agyTranscriptPath = join(
    now.conversation?.configDir ?? "",
    "brain",
    now.conversation?.value ?? "",
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  const agyKnownTokenKeys = new Set([
    "input_tokens",
    "cache_read_tokens",
    "output_tokens",
  ]);
  const plannerLifeKeys = new Set<string>();
  const unexpectedTokenKeys = new Set<string>();
  for (const line of (await readFile(agyTranscriptPath, "utf8"))
    .trim()
    .split("\n")) {
    if (!line) continue;
    const step = JSON.parse(line) as Record<string, unknown>;
    if (step.type !== "PLANNER_RESPONSE") continue;
    for (const k of Object.keys(step)) {
      if (/ttl|expir|life|ephemeral|cache_?creation/i.test(k)) {
        plannerLifeKeys.add(k);
      } else if (!agyKnownTokenKeys.has(k) && /cache|token/i.test(k)) {
        unexpectedTokenKeys.add(k);
      }
    }
  }

  const nativeLifeLogHits = agyLogLines.filter((l) =>
    l.includes("carries cache life fields"),
  );
  if (nativeLifeLogHits.length > 0 || plannerLifeKeys.size > 0) {
    throw new Error(
      [
        "Antigravity now exposes a native prompt-cache TTL / life field:",
        ...nativeLifeLogHits.map((l) => `  log: ${l}`),
        ...(plannerLifeKeys.size > 0
          ? [
              `  transcript PLANNER_RESPONSE keys: ${[...plannerLifeKeys].join(", ")}`,
            ]
          : []),
        "What to do:",
        "  1. Read the provider's native cache TTL in src/conversation/antigravity.ts and/or src/runner/antigravity.ts instead of the empirical ANTIGRAVITY_CACHE_LIFE table in src/conversation/cache.ts.",
        "  2. Drop `estimated: true` on Antigravity CacheCall events once the real TTL is used (and remove scripts/agy-cache-life.ts + `just agy-cache-life` if no longer needed).",
        "  3. Update docs/antigravity/SHORTCOMINGS.org (item 14), BRIEF.org, HARNESS-FEATURE-MATRIX.md, and this check in test/live-harnesses.ts.",
      ].join("\n"),
    );
  }

  if (unexpectedTokenKeys.size > 0) {
    throw new Error(
      [
        `Antigravity's transcript_full.jsonl PLANNER_RESPONSE now includes new token/cache fields: ${[...unexpectedTokenKeys].join(", ")}`,
        "What to do:",
        "  1. Wire the new field(s) into modelItems in src/conversation/antigravity.ts (e.g. spent.cacheWrite if cache_write_tokens was added).",
        "  2. Update docs/antigravity/SHORTCOMINGS.org (item 14), BRIEF.org, HARNESS-FEATURE-MATRIX.md, and agyKnownTokenKeys in test/live-harnesses.ts.",
      ].join("\n"),
    );
  }

  // Preview has no side effects.
  const beforePreview = await record(id);
  const preview = JSON.parse(
    await ama(
      [
        "agent",
        "harness",
        id,
        "--profile",
        "-",
        "--preview",
        ...HARNESSES.claude.model,
      ],
      JSON.stringify(agyClaudeProfile),
    ),
  ) as {
    ok: boolean;
    empty: boolean;
    counts: { prompts: number; calls: number };
  };
  expect(preview.ok).toBe(true);
  expect(preview.empty).toBe(false);
  expect(preview.counts.prompts).toBeGreaterThanOrEqual(2);
  expect(preview.counts.calls).toBeGreaterThanOrEqual(1);
  expect((await record(id)).conversation?.value).toBe(
    beforePreview.conversation?.value,
  );

  // Induced failure (non-existent target binary) rolls back cleanly and keeps source usable.
  const badSwitch = Bun.spawn(
    [
      ...SELF,
      "agent",
      "harness",
      id,
      "--profile",
      "-",
      ...HARNESSES.claude.model,
    ],
    {
      env,
      stdin: new TextEncoder().encode(
        JSON.stringify({
          ...agyClaudeProfile,
          name: "bad-claude",
          command: "/nonexistent/claude-binary",
        }),
      ),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(await badSwitch.exited).not.toBe(0);
  const afterFail = await record(id);
  expect(afterFail.harness).toBe("antigravity");
  expect(afterFail.conversation?.value).toBe(beforePreview.conversation?.value);

  // 1) Antigravity -> Claude Code (via OmniSession).
  await ama(
    ["agent", "harness", id, "--profile", "-", ...HARNESSES.claude.model],
    JSON.stringify(agyClaudeProfile),
  );
  expect((await record(id)).harness).toBe("claude");
  await ama(
    ["agent", "prompt", id],
    "Without running any tool: state the codeword from my first message and the word that `cat agy-tool.txt` printed.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  const claudeReply = await ama(["agent", "read", id]);
  expect(claudeReply.toLowerCase()).toContain(EDIT_WORD);
  expect(claudeReply.toLowerCase()).toContain(AGY_TOOL_WORD);
  expect(claudeReply.toLowerCase()).not.toContain(REWIND_WORD);

  // New tool work + resume in Claude Code.
  await writeFile(join(folder, "claude-tool.txt"), `${CLAUDE_TOOL_WORD}\n`);
  await ama(
    ["agent", "prompt", id],
    "Run `cat claude-tool.txt` with your shell tool and reply with the word it prints only.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  expect((await ama(["agent", "read", id])).toLowerCase()).toContain(
    CLAUDE_TOOL_WORD,
  );
  await closeAndResume(id);

  // 2) Claude Code -> Antigravity (via OmniSession, multi-stint switch back).
  await ama(
    ["agent", "harness", id, "--profile", "-", "--model", "gemini-3.8-flash"],
    JSON.stringify(agyBackProfile),
  );
  const agyAfterClaude = await record(id);
  expect(agyAfterClaude.harness).toBe("antigravity");
  expect(agyAfterClaude.conversation?.earlier?.length).toBe(2);
  await ama(
    ["agent", "prompt", id],
    "Without running any tool: state the codeword from the first message and the word from `cat claude-tool.txt`.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  const agyReply1 = await ama(["agent", "read", id]);
  expect(agyReply1.toLowerCase()).toContain(EDIT_WORD);
  expect(agyReply1.toLowerCase()).toContain(CLAUDE_TOOL_WORD);
  // Resume Antigravity in a fresh process and verify it kept the reply + chain.
  await closeAndResume(id);

  // 3) Antigravity -> Codex (via OmniSession).
  await ama(
    ["agent", "harness", id, "--profile", "-", ...HARNESSES.codex.model],
    JSON.stringify(agyCodexProfile),
  );
  expect((await record(id)).harness).toBe("codex");
  await ama(
    ["agent", "prompt", id],
    "Without running any tool: state the codeword from the first message and the word from `cat claude-tool.txt`.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  const codexReply = await ama(["agent", "read", id]);
  expect(codexReply.toLowerCase()).toContain(EDIT_WORD);
  expect(codexReply.toLowerCase()).toContain(CLAUDE_TOOL_WORD);
  await writeFile(join(folder, "codex-tool.txt"), `${CODEX_TOOL_WORD}\n`);
  await ama(
    ["agent", "prompt", id],
    "Run `cat codex-tool.txt` with your shell tool and reply with the word it prints only.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  expect((await ama(["agent", "read", id])).toLowerCase()).toContain(
    CODEX_TOOL_WORD,
  );
  await closeAndResume(id);

  // 4) Codex -> Antigravity (via OmniSession).
  await ama(
    ["agent", "harness", id, "--profile", "-", "--model", "gemini-3.8-flash"],
    JSON.stringify(agyProfile),
  );
  const agyAfterCodex = await record(id);
  expect(agyAfterCodex.harness).toBe("antigravity");
  expect(agyAfterCodex.conversation?.earlier?.length).toBe(4);
  await ama(
    ["agent", "prompt", id],
    "Without running any tool: state the codeword from the first message and the word from `cat codex-tool.txt`.",
  );
  now = await settle(id);
  expect(now.activity).toBe("idle");
  const agyReply2 = await ama(["agent", "read", id]);
  expect(agyReply2.toLowerCase()).toContain(EDIT_WORD);
  expect(agyReply2.toLowerCase()).toContain(CODEX_TOOL_WORD);

  // Walk chainPage from newest to oldest and verify switch dividers appear and no prompt is duplicated.
  const allEntries = [];
  let cursor: number | null = null;
  for (let i = 0; i < 20; i++) {
    const page = await chainPage(agentOf(now), null, cursor);
    if (!page) break;
    allEntries.unshift(...page.entries);
    if (page.before === null) break;
    cursor = page.before;
  }
  const switchDividers = allEntries.filter(
    (e) => e.kind === "divider" && e.label.startsWith("Switched from "),
  );
  expect(switchDividers).toHaveLength(4);
  const promptsWithEditWord = allEntries.filter(
    (e) => e.kind === "prompt" && e.text.includes(EDIT_WORD),
  );
  expect(promptsWithEditWord).toHaveLength(1);

  await ama(["agent", "close", id]);
}, 900_000);
