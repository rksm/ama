import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SUMMARY_PROMPT } from "../ai/summary.ts";
import { TABLES } from "../page/keys.ts";
import type { ProfileConfig } from "../runner/profiles.ts";
import {
  CONFIG_TEMPLATE,
  type Config,
  DEFAULT_CONFIG,
  handleEditConfig,
  parseConfig,
  readAppSettings,
  readConfig,
  ruleLabels,
  watchConfig,
} from "./config.ts";

const width = (overview: number | null): Config => ({
  ...DEFAULT_CONFIG,
  maxWidth: { ...DEFAULT_CONFIG.maxWidth, overview },
});

test("config.yaml sets the overview's max-width in pixels, or none for the full window", () => {
  expect(parseConfig("max-width:\n  overview: 1800\n")).toEqual(width(1800));
  expect(parseConfig("max-width:\n  overview: none\n")).toEqual(width(null));
  // A missing key keeps its default, and a file of comments sets nothing.
  expect(parseConfig("# nothing yet\n")).toEqual(DEFAULT_CONFIG);
  expect(parseConfig("")).toEqual(DEFAULT_CONFIG);
});

const conversation = (text: string) => parseConfig(text).conversation;

test("the conversation section sets the page's max-width, its column and margin in pixels, the prompt box's heights, the block viewer, the prompt's focus, the scroll on a send, and whether tools and thinking show", () => {
  expect(DEFAULT_CONFIG.conversation).toEqual({
    maxWidth: 1100,
    column: { width: 680, margin: 124 },
    promptHeight: { min: 3, max: 50 },
    blockViewer: "desktop",
    focusPrompt: true,
    scrollToBottomOnSend: true,
    showTools: true,
    showThinking: true,
  });
  // A missing key keeps its default, also inside the column.
  expect(
    conversation(
      [
        "conversation:",
        "  max-width: none",
        "  column: {width: 720}",
        "  prompt-max-height: 80",
        "  block-viewer: emacsclient -n",
        "  focus-prompt: false",
        "  scroll-to-bottom-on-send: false",
        "  show-tools: false",
        "  show-thinking: false",
      ].join("\n"),
    ),
  ).toEqual({
    maxWidth: null,
    column: { width: 720, margin: 124 },
    promptHeight: { min: 3, max: 80 },
    blockViewer: "emacsclient -n",
    focusPrompt: false,
    scrollToBottomOnSend: false,
    showTools: false,
    showThinking: false,
  });
  expect(conversation("conversation:\n").focusPrompt).toBe(true);
  expect(
    conversation("conversation: {prompt-min-height: 5, prompt-max-height: 80}")
      .promptHeight,
  ).toEqual({ min: 5, max: 80 });
  for (const key of ["prompt-min-height", "prompt-max-height"])
    for (const bad of ["0", "101", "33.3", "half"])
      expect(() => parseConfig(`conversation: {${key}: ${bad}}`)).toThrow(
        `conversation.${key} must be`,
      );
  for (const [text, problem] of [
    ["conversation: 3", "conversation must hold keys"],
    ["conversation: {max-width: 0}", "conversation.max-width must be"],
    [
      "conversation: {column: {margin: none}}",
      "conversation.column.margin must be",
    ],
    [
      "conversation: {column: {gutter: 100}}",
      'unknown key "conversation.column.gutter"',
    ],
    [
      "conversation: {block-viewer: true}",
      "conversation.block-viewer must be desktop or a command line",
    ],
    [
      "conversation: {focus-prompt: no}",
      "conversation.focus-prompt must be true or false",
    ],
    [
      "conversation: {scroll-to-bottom-on-send: 1}",
      "conversation.scroll-to-bottom-on-send must be true or false",
    ],
    ["conversation: {focus: false}", 'unknown key "conversation.focus"'],
  ] as const)
    expect(() => parseConfig(text)).toThrow(problem);
});

test("the keys that the conversation section replaced are unknown keys", () => {
  expect(() =>
    parseConfig(
      [
        "max-width: {conversation: 1400}",
        "conversation-column: {width: 720}",
        "prompt-min-height: 5",
        "prompt-max-height: 80",
        "block-viewer: emacsclient -n",
      ].join("\n"),
    ),
  ).toThrow(
    'unknown key "max-width.conversation"; unknown key "conversation-column"; unknown key "prompt-min-height"; unknown key "prompt-max-height"; unknown key "block-viewer"',
  );
});

test("overview.show-cache starts the overview with the prompt cache's pill, on by default", () => {
  expect(DEFAULT_CONFIG.overview).toEqual({ showCache: true });
  expect(parseConfig("overview: {show-cache: false}\n").overview).toEqual({
    showCache: false,
  });
  expect(parseConfig("overview:\n").overview.showCache).toBe(true);
  for (const [text, problem] of [
    ["overview: 3", "overview must hold keys"],
    ["overview: {show-cache: no}", "overview.show-cache must be true or false"],
    ["overview: {cache: false}", 'unknown key "overview.cache"'],
  ] as const)
    expect(() => parseConfig(text)).toThrow(problem);
});

test("open-files turns the files of o on or off, on by default", () => {
  expect(DEFAULT_CONFIG.openFiles).toBe(true);
  expect(parseConfig("open-files: false\n").openFiles).toBe(false);
  expect(() => parseConfig("open-files: no\n")).toThrow(
    "open-files must be true or false",
  );
});

test("the avy section sets the label keys, the pause, and the background, each over avy's default", () => {
  expect(DEFAULT_CONFIG.avy).toEqual({
    keys: "asdfghjkl",
    timeout: 0.5,
    background: false,
    actionHelp: true,
  });
  expect(parseConfig("avy: {keys: astgneio, timeout: 0.4}\n").avy).toEqual({
    keys: "astgneio",
    timeout: 0.4,
    background: false,
    actionHelp: true,
  });
  expect(parseConfig("avy: {action-help: false}\n").avy.actionHelp).toBe(false);
  expect(parseConfig("avy: {background: true}\n").avy.background).toBe(true);
  for (const [text, problem] of [
    ["avy: {keys: a}", "avy.keys must be two or more different characters"],
    ["avy: {keys: aab}", "avy.keys must be two or more different characters"],
    ["avy: {keys: 'a b'}", "avy.keys must be two or more different characters"],
    ["avy: {timeout: 0}", "avy.timeout must be a number of seconds up to 10"],
    ["avy: {background: 1}", "avy.background must be true or false"],
    ["avy: {action-help: 1}", "avy.action-help must be true or false"],
    ["avy: {style: pre}", 'unknown key "avy.style"'],
    ["avy: fast", "avy must hold keys"],
  ] as const)
    expect(() => parseConfig(`${text}\n`)).toThrow(problem);
});

test("emacs-selection turns the mark on or off, off by default", () => {
  expect(DEFAULT_CONFIG.emacsSelection).toBe(false);
  expect(parseConfig("emacs-selection: true\n").emacsSelection).toBe(true);
  expect(() => parseConfig("emacs-selection: yes please\n")).toThrow(
    "emacs-selection must be true or false",
  );
});

test("key-hints shows or hides the pages' keys, shown by default", () => {
  expect(DEFAULT_CONFIG.keyHints).toBe(true);
  expect(parseConfig("key-hints: false\n").keyHints).toBe(false);
  expect(() => parseConfig("key-hints: off\n")).toThrow(
    "key-hints must be true or false",
  );
});

test("windmove-prompts makes the prompt boxes steps of s-n and s-p, on by default", () => {
  expect(DEFAULT_CONFIG.windmovePrompts).toBe(true);
  expect(parseConfig("windmove-prompts: false\n").windmovePrompts).toBe(false);
  expect(() => parseConfig("windmove-prompts: no\n")).toThrow(
    "windmove-prompts must be true or false",
  );
});

test("file-opener is the desktop's opener or a command line, the desktop by default", () => {
  expect(DEFAULT_CONFIG.fileOpener).toBe("desktop");
  expect(parseConfig("file-opener: emacsclient -n\n").fileOpener).toBe(
    "emacsclient -n",
  );
  for (const bad of ['""', "[emacsclient, -n]", "true"])
    expect(() => parseConfig(`file-opener: ${bad}\n`)).toThrow(
      "file-opener must be desktop or a command line",
    );
});

test("open-links has the browser or the desktop open links to other sites, the browser by default", () => {
  expect(DEFAULT_CONFIG.openLinks).toBe("browser");
  expect(parseConfig("open-links: desktop\n").openLinks).toBe("desktop");
  expect(() => parseConfig("open-links: firefox\n")).toThrow(
    'open-links must be browser or desktop, not "firefox"',
  );
});

test("a bad value, an unknown key, or a broken file is refused with each problem", () => {
  expect(() => parseConfig("max-width: 1600")).toThrow(
    "max-width must hold keys",
  );
  expect(() => parseConfig("max-width: {overview: 0}")).toThrow(
    "max-width.overview must be",
  );
  expect(() => parseConfig("max-width: {overview: wide}")).toThrow(
    'not "wide"',
  );
  expect(() => parseConfig("max-width: {overview: 12.5}")).toThrow(
    "max-width.overview must be",
  );
  expect(() => parseConfig("max-width: {closed: 900}")).toThrow(
    'unknown key "max-width.closed"',
  );
  expect(() =>
    parseConfig("max_width: 1600\nmax-width: {overview: -1}"),
  ).toThrow(/unknown key "max_width"; max-width.overview must be/);
  expect(() => parseConfig("- 1600")).toThrow("must hold keys");
  expect(() => parseConfig("max-width: [1")).toThrow();
});

test("the summaries section sets the provider, the model, the effort, fast mode, and the prompt", () => {
  expect(DEFAULT_CONFIG.summaries).toEqual({
    provider: "codex",
    model: "gpt-6-luna",
    effort: "low",
    fast: false,
    prompt: DEFAULT_SUMMARY_PROMPT,
  });
  const text =
    "summaries:\n  provider: none\n  model: gpt-x\n  effort: none\n  fast: true\n  prompt: |\n    Write the status.\n";
  expect(parseConfig(text).summaries).toEqual({
    provider: "none",
    model: "gpt-x",
    effort: "none",
    fast: true,
    prompt: "Write the status.",
  });
  // A missing key keeps its default.
  expect(parseConfig("summaries:\n  effort: high\n").summaries).toEqual({
    ...DEFAULT_CONFIG.summaries,
    effort: "high",
  });
  expect(parseConfig("summaries:\n").summaries).toEqual(
    DEFAULT_CONFIG.summaries,
  );
  // Claude writes them with a model and an effort that claude takes.
  expect(
    parseConfig(
      "summaries:\n  provider: claude\n  model: haiku\n  effort: medium\n",
    ).summaries,
  ).toMatchObject({ provider: "claude", model: "haiku", effort: "medium" });
});

test("a bad summaries value is refused with each problem", () => {
  expect(() =>
    parseConfig(
      "summaries:\n  provider: pi\n  model: ''\n  effort: 3\n  fast: yes\n  prompt: []\n  speed: 2\n",
    ),
  ).toThrow(
    'summaries.provider must be codex or claude or none, not "pi"; summaries.model must be a model name, such as gpt-6-luna; summaries.effort must be text; summaries.fast must be true or false; summaries.prompt must be text; unknown key "summaries.speed"',
  );
  // The model, the effort, and fast mode must fit the provider.
  expect(() =>
    parseConfig(
      "summaries:\n  provider: claude\n  effort: none\n  fast: true\n",
    ),
  ).toThrow(
    'summaries.model gpt-6-luna runs on codex, not on the provider claude; summaries.effort must be low, medium, high, xhigh, max for claude, not "none"; summaries.fast works only for codex, not claude',
  );
  expect(() => parseConfig("summaries:\n  effort: minimal\n")).toThrow(
    'summaries.effort must be none, low, medium, high for codex, not "minimal"',
  );
  expect(() => parseConfig("summaries: fast\n")).toThrow(
    "summaries must hold keys",
  );
});

test("the reply section sets the harness, the model, the effort, fast mode, and the prompt", () => {
  const text =
    "reply:\n  harness: pi\n  model: anthropic/claude-haiku-4-5\n  effort: off\n  prompt: |\n    Answer in German.\n    Keep it short.\n";
  expect(parseConfig(text).reply).toEqual({
    harness: "pi",
    model: "anthropic/claude-haiku-4-5",
    effort: "off",
    fast: false,
    prompt: "Answer in German.\nKeep it short.",
  });
  expect(
    parseConfig("reply:\n  harness: codex\n  fast: true\n").reply.fast,
  ).toBe(true);
  // A missing key keeps its default.
  expect(parseConfig("reply:\n  effort: high\n").reply).toEqual({
    ...DEFAULT_CONFIG.reply,
    effort: "high",
  });
  expect(parseConfig("reply:\n").reply).toEqual(DEFAULT_CONFIG.reply);
});

test("a bad reply value is refused with each problem, and the effort must fit the harness", () => {
  expect(() =>
    parseConfig(
      "reply:\n  harness: grok\n  model: ''\n  prompt: 3\n  fast: yes\n  speed: 1\n",
    ),
  ).toThrow(
    'reply.harness must be claude, codex, pi, not "grok"; reply.model must be text; reply.prompt must be text; reply.fast must be true or false; unknown key "reply.speed"',
  );
  expect(() => parseConfig("reply:\n  fast: true\n")).toThrow(
    "reply.fast works only for codex, not claude",
  );
  // Claude's default effort, medium, is one that Codex takes too, but "none" is not Claude's.
  expect(parseConfig("reply:\n  harness: codex\n").reply.effort).toBe("medium");
  expect(() => parseConfig("reply:\n  effort: none\n")).toThrow(
    'reply.effort must be low, medium, high, xhigh, max for claude, not "none"',
  );
  expect(() => parseConfig("reply: claude\n")).toThrow("reply must hold keys");
});

test("the auto-summaries section sets the switch at start and the three times in seconds", () => {
  expect(DEFAULT_CONFIG.autoSummaries).toEqual({
    onAtStart: false,
    delay: 30,
    lineQuiet: 300,
    lineMax: 1800,
  });
  const text =
    "auto-summaries:\n  on-at-start: true\n  delay: 0\n  line-quiet: 60\n  line-max: 600\n";
  expect(parseConfig(text).autoSummaries).toEqual({
    onAtStart: true,
    delay: 0,
    lineQuiet: 60,
    lineMax: 600,
  });
  // A missing key keeps its default.
  expect(parseConfig("auto-summaries:\n  delay: 10\n").autoSummaries).toEqual({
    ...DEFAULT_CONFIG.autoSummaries,
    delay: 10,
  });
  expect(() =>
    parseConfig(
      "auto-summaries:\n  on-at-start: yes\n  delay: -1\n  line-quiet: 2.5\n  line-max: 5m\n  speed: 2\n",
    ),
  ).toThrow(
    'auto-summaries.on-at-start must be true or false; auto-summaries.delay must be a whole number of seconds, not -1; auto-summaries.line-quiet must be a whole number of seconds, not 2.5; auto-summaries.line-max must be a whole number of seconds, not "5m"; unknown key "auto-summaries.speed"',
  );
  expect(() => parseConfig("auto-summaries: 30\n")).toThrow(
    "auto-summaries must hold keys",
  );
});

test("the completion section sets the switches and the numbers", () => {
  expect(
    parseConfig(
      "completion:\n  copilot: true\n  messages: 0\n  copilot-idle-delay: 0\n  copilot-command: [node, server.js]\n  copilot-prompt: ' My notes. '\n  other-conversations: false\n  closed-days: 0\n  copilot-model: mellum2-12b\n  copilot-llama-server: http://storm:9000\n  copilot-gate: 0\n  copilot-max-tokens: 8\n  copilot-max-words: 1\n  copilot-temperature: 0.3\n  copilot-stop-at-newline: false\n  copilot-inside-text: true\n",
    ).completion,
  ).toEqual({
    ...DEFAULT_CONFIG.completion,
    copilot: true,
    messages: 0,
    copilotIdleDelay: 0,
    copilotCommand: ["node", "server.js"],
    copilotPrompt: "My notes.",
    otherConversations: false,
    closedDays: 0,
    copilotModel: "mellum2-12b",
    copilotLlamaServer: "http://storm:9000",
    copilotGate: 0,
    copilotMaxTokens: 8,
    copilotMaxWords: 1,
    copilotTemperature: 0.3,
    copilotStopAtNewline: false,
    copilotInsideText: true,
  });
  expect(() =>
    parseConfig(
      "completion:\n  list: no\n  closed-days: -1\n  copilot-idle-delay: 2.5\n  copilot-command: []\n  delay: 1\n",
    ),
  ).toThrow(
    'completion.list must be true or false; completion.closed-days must be a whole number from 0, not -1; completion.copilot-idle-delay must be a whole number from 0, not 2.5; completion.copilot-command must be a command as a list of words, such as [copilot-language-server, --stdio]; unknown key "completion.delay"',
  );
  expect(() =>
    parseConfig(
      "completion:\n  copilot-model: ''\n  copilot-llama-server: storm:9000\n  copilot-gate: 1.5\n  copilot-max-tokens: 0\n  copilot-temperature: -1\n",
    ),
  ).toThrow(
    "completion.copilot-model must be github or the name of a model that llama-server serves, such as qwen2.5-coder-7b; completion.copilot-llama-server must be an http address, such as http://127.0.0.1:8012; completion.copilot-gate must be a number from 0 to 1, not 1.5; completion.copilot-max-tokens must be a whole number from 1, not 0; completion.copilot-temperature must be a number from 0 to 2, not -1",
  );
  expect(() => parseConfig("completion: true\n")).toThrow(
    "completion must hold keys",
  );
});

test("clippy-profile names the profile that Clippy starts with", () => {
  expect(DEFAULT_CONFIG.clippyProfile).toBe("claude");
  expect(parseConfig("clippy-profile: pi\n").clippyProfile).toBe("pi");
  expect(
    parseConfig(
      "clippy-profile: helper\nprofiles:\n  helper: {harness: codex}\n",
    ).clippyProfile,
  ).toBe("helper");
  expect(() => parseConfig("clippy-profile: nobody\n")).toThrow(
    'clippy-profile must name a profile: claude, codex, pi, antigravity, not "nobody"',
  );
});

test("default-agent names the profile that RET starts, and agent-models each new agent's model and effort", () => {
  expect(DEFAULT_CONFIG.defaultAgent).toBe("claude");
  expect(parseConfig("default-agent: codex\n").defaultAgent).toBe("codex");
  // A profile of the file counts, also when it comes after.
  expect(
    parseConfig("default-agent: work\nprofiles:\n  work: {harness: claude}\n")
      .defaultAgent,
  ).toBe("work");
  for (const bad of ["grok", "[pi]", '""'])
    expect(() => parseConfig(`default-agent: ${bad}\n`)).toThrow(
      "default-agent must name a profile: claude, codex, pi",
    );

  // A missing agent or key keeps the program's own.
  const text =
    "agent-models:\n  claude:\n    model: opus\n    effort: high\n  codex:\n    model: gpt-6-luna\n";
  expect(parseConfig(text).agentModels).toEqual({
    claude: { model: "opus", effort: "high" },
    codex: { model: "gpt-6-luna", effort: null },
    pi: { model: null, effort: null },
    antigravity: { model: null, effort: null },
  });
  expect(parseConfig("agent-models:\n").agentModels).toEqual(
    DEFAULT_CONFIG.agentModels,
  );
  expect(DEFAULT_CONFIG.agentModels.claude).toEqual({
    model: null,
    effort: null,
  });
  expect(() => parseConfig("agent-models:\n  grok: {model: x}\n")).toThrow(
    'unknown agent "agent-models.grok": the agents are claude, codex, pi',
  );
  expect(() => parseConfig("agent-models:\n  pi: {fast: true}\n")).toThrow(
    'unknown key "agent-models.pi.fast"',
  );
  expect(() => parseConfig("agent-models:\n  pi: opus\n")).toThrow(
    "agent-models.pi must hold keys",
  );
  // The server types each into a command line.
  for (const bad of ['"opus high"', '""', "7", "[opus]"])
    expect(() => parseConfig(`agent-models:\n  pi: {model: ${bad}}\n`)).toThrow(
      "agent-models.pi.model must be one word",
    );
});

test("the keys section rebinds a page's commands and the palette's, and [] unbinds one", () => {
  const text =
    'keys:\n  overview:\n    next-row: [j, ↓]\n    help: ["?", F1]\n    refresh: []\n  closed:\n  palette:\n    next-entry: [C-j]\n';
  expect(parseConfig(text).keys).toEqual({
    overview: { "next-row": ["j", "↓"], help: ["?", "F1"], refresh: [] },
    conversation: {},
    closed: {},
    stats: {},
    quota: {},
    routines: {},
    "routines-log": {},
    "routines-timeline": {},
    "routine-editor": {},
    search: {},
    notes: {},
    status: {},
    "status-log": {},
    log: {},
    palette: { "next-entry": ["C-j"] },
    "branch-menu": {},
    "merge-menu": {},
    "side-menu": {},
  });
});

test("keys.general binds a command on each page that has it, and a page's section overrides it", () => {
  const text = [
    "keys:",
    "  general:",
    "    help: [F1]",
    "    next-row: [j]",
    "    next-entry: [C-j]",
    "  closed:",
    "    help: [F2]",
    "",
  ].join("\n");
  expect(parseConfig(text).keys).toEqual({
    overview: { help: ["F1"], "next-row": ["j"] },
    // The conversation page has no next-row.
    conversation: { help: ["F1"] },
    closed: { help: ["F2"], "next-row": ["j"] },
    stats: { help: ["F1"], "next-row": ["j"] },
    quota: { help: ["F1"], "next-row": ["j"] },
    routines: { help: ["F1"], "next-row": ["j"] },
    "routines-log": { help: ["F1"], "next-row": ["j"] },
    "routines-timeline": { help: ["F1"], "next-row": ["j"] },
    // The routine editor has no next-row.
    "routine-editor": { help: ["F1"] },
    search: { help: ["F1"], "next-row": ["j"] },
    notes: { help: ["F1"], "next-row": ["j"] },
    status: { help: ["F1"], "next-row": ["j"] },
    "status-log": { help: ["F1"], "next-row": ["j"] },
    log: { help: ["F1"], "next-row": ["j"] },
    palette: { "next-entry": ["C-j"] },
    "branch-menu": {},
    "merge-menu": {},
    "side-menu": {},
  });
});

test("the old h alias for Silence leaves timed hiding and other settings intact", () => {
  const config = parseConfig(
    "emacs-selection: true\nkeys:\n  overview:\n    status-silenced: [S s, h]",
  );
  expect(config.emacsSelection).toBe(true);
  expect(config.keys.overview["status-silenced"]).toEqual(["S s"]);
});

test("a bad keys section is refused with each problem", () => {
  const text = [
    "keys:",
    "  sidebar: {}",
    "  general:",
    "    beam: [b]",
    "  constructor: {}",
    "  overview:",
    "    teleport: [j]",
    "    next-row: n",
    "    help: [?]",
    "    edit-labels: [S-f, Ctrl-x]",
    "    refresh: [n]",
    "    palette: [x]",
    "  closed:",
    "    overview: [g]",
    "  palette:",
    "    run-entry: [C-x]",
    "    close-palette: [q]",
    "",
  ].join("\n");
  let message = "";
  try {
    parseConfig(text);
  } catch (err) {
    message = String(err);
  }
  for (const problem of [
    'unknown section "keys.sidebar"',
    // A name that every object has is no page either.
    'unknown section "keys.constructor"',
    'unknown command "keys.overview.teleport"',
    'unknown command "keys.general.beam"',
    "keys.overview.next-row must be a list of keys",
    // YAML reads an unquoted ? as a map.
    "keys.overview.help must be a list of keys",
    'keys.overview.edit-labels: no keydown is named "S-f", "Ctrl-x"',
    'keys.overview: "n" is bound twice, to next-row and refresh',
    'keys.overview: "x" (palette) applies in text fields',
    'keys.closed: "g" is bound twice, to reload and overview',
    // The palette's field has the focus.
    'keys.palette: "C-x" (run-entry) starts "C-x h" (mark-all-entries)',
    'keys.palette: "q" (close-palette) applies in text fields',
  ])
    expect(message).toContain(problem);
});

test("legacy literal C-u sequences and non-digit digit-argument bindings are refused", () => {
  const text = [
    "keys:",
    "  general:",
    "    digit-argument: [C-a]",
    "    pop-to-mark-command: [C-u C-SPC]",
    "  conversation:",
    "    mark-unread-stay: [C-u C-M-u]",
  ].join("\n");
  let message = "";
  try {
    parseConfig(text);
  } catch (err) {
    message = String(err);
  }
  expect(message).toContain('digit-argument key "C-a" must end in a digit 0-9');
  expect(message).toContain(
    '"C-u C-SPC" (pop-to-mark-command) starts with "C-u" (prefix-argument)',
  );
  expect(message).toContain(
    '"C-u C-M-u" (mark-unread-stay) starts with "C-u" (prefix-argument)',
  );
});

test("profiles replace the defaults of their names, and take the rest from their harness's", () => {
  expect(DEFAULT_CONFIG.profiles.claude).toEqual({
    harness: "claude",
    command: "claude",
    args: [],
    env: {},
    permissionMode: "bypassPermissions",
  });
  const text = [
    "profiles:",
    "  claude: {args: [--verbose]}",
    "  work:",
    "    harness: claude",
    "    command: claude-wrapper",
    "    env: {CLAUDE_CONFIG_DIR: /home/r/.claude-work}",
    "    permission-mode: default",
    "  test: {harness: fake, command: bun, args: [fake-harness.ts]}",
    "",
  ].join("\n");
  const { profiles } = parseConfig(text);
  expect(Object.keys(profiles)).toEqual([
    "claude",
    "codex",
    "pi",
    "antigravity",
    "work",
    "test",
  ]);
  expect(profiles.claude).toEqual({
    ...(DEFAULT_CONFIG.profiles.claude as ProfileConfig),
    args: ["--verbose"],
  });
  expect(profiles.codex).toEqual(DEFAULT_CONFIG.profiles.codex);
  expect(profiles.work).toEqual({
    harness: "claude",
    command: "claude-wrapper",
    args: [],
    env: { CLAUDE_CONFIG_DIR: "/home/r/.claude-work" },
    permissionMode: "default",
  });
  expect(profiles.test).toEqual({
    harness: "fake",
    command: "bun",
    args: ["fake-harness.ts"],
    env: {},
    permissionMode: null,
  });
  expect(parseConfig("profiles:\n").profiles).toEqual(DEFAULT_CONFIG.profiles);
  for (const [bad, problem] of [
    [
      "work: {command: x}",
      "profiles.work.harness must be claude, codex, pi, antigravity, fake, not undefined",
    ],
    ["work: {harness: grok}", "profiles.work.harness must be"],
    ["test: {harness: fake}", "profiles.test needs a command"],
    [
      "claude: {command: my claude}",
      "profiles.claude.command must be one word",
    ],
    ["claude: {args: --x}", "profiles.claude.args must be a list of words"],
    ["claude: {env: {A: 1}}", "profiles.claude.env must map variables to text"],
    [
      "claude: {env: {CLAUDE_CONFIG_DIR: ~/.claude-work}}",
      "profiles.claude.env.CLAUDE_CONFIG_DIR must be an absolute path",
    ],
    [
      "agy: {harness: antigravity, args: [--gemini-dir=~/.gemini-work]}",
      "profiles.agy.args: --gemini-dir must be an absolute path",
    ],
    [
      "claude: {permission-mode: [x]}",
      "profiles.claude.permission-mode must be one word",
    ],
    ["claude: {model: opus}", 'unknown key "profiles.claude.model"'],
    ["claude:", "profiles.claude must hold keys"],
    ['"my work": {harness: pi}', 'the profile name "my work" must be one word'],
  ])
    expect(() => parseConfig(`profiles:\n  ${bad}\n`)).toThrow(problem);
});

test("a shared machine list skips the local host but keeps other sessions", () => {
  const text = `machines:
  - {label: storm, ssh: storm, session: storm}
  - {label: tuxedo, ssh: tuxedo, session: tuxedo}
  - {label: extra, ssh: storm, session: extra}
quota: {machine: storm}
`;
  const storm = parseConfig(text, "storm");
  const tuxedo = parseConfig(text, "tuxedo");
  expect(storm.machines.map((m) => m.label)).toEqual(["tuxedo", "extra"]);
  expect(tuxedo.machines.map((m) => m.label)).toEqual(["storm", "extra"]);
  expect(storm.quota.machine).toBeNull();
  expect(tuxedo.quota.machine).toBe("storm");
});

test("machines lists the machines besides this one, each with a label, an SSH target, a session, and the live sync on or off", () => {
  expect(DEFAULT_CONFIG.machines).toEqual([]);
  const text =
    "machines:\n  - {label: agent-1, ssh: robert@agent-1, session: main}\n  - {label: mac, ssh: mac, session: ama-2, live: false}\n";
  expect(parseConfig(text).machines).toEqual([
    { label: "agent-1", ssh: "robert@agent-1", session: "main", live: true },
    { label: "mac", ssh: "mac", session: "ama-2", live: false },
  ]);
  expect(parseConfig("machines:\n").machines).toEqual([]);
  for (const [bad, problem] of [
    ["machines: agent-1", "machines must be a list"],
    ["machines: [agent-1]", "machines[0] must hold label, ssh, and session"],
    [
      "machines: [{label: a, ssh: a, session: s, port: 22}]",
      'unknown key "machines[0].port"',
    ],
    [
      "machines: [{label: 'a:b', ssh: a, session: s}]",
      "machines[0].label must be one word",
    ],
    ["machines: [{label: local, ssh: a, session: s}]", "but not local"],
    [
      "machines: [{label: a, ssh: a, session: s}, {label: a, ssh: b, session: s}]",
      "machines[1].label a names two machines",
    ],
    [
      "machines: [{label: a, ssh: -oProxyCommand=x, session: s}]",
      "machines[0].ssh must be an SSH target",
    ],
    [
      "machines: [{label: a, session: s}]",
      "machines[0].ssh must be an SSH target",
    ],
    [
      "machines: [{label: a, ssh: a, session: Main}]",
      'machines[0].session: bad session name "Main"',
    ],
    [
      "machines: [{label: a, ssh: a}]",
      "machines[0].session must be a session name",
    ],
    [
      "machines: [{label: a, ssh: a, session: s, live: no}]",
      "machines[0].live must be true or false",
    ],
  ])
    expect(() => parseConfig(`${bad}\n`)).toThrow(problem);
});

test("resume-after-restart is off by default", () => {
  expect(DEFAULT_CONFIG.resumeAfterRestart).toBe(false);
  expect(parseConfig("resume-after-restart: true\n").resumeAfterRestart).toBe(
    true,
  );
  expect(() => parseConfig("resume-after-restart: yes please\n")).toThrow(
    "resume-after-restart must be true or false",
  );
});

test("message-hold takes seconds, 0 or more, 30 by default", () => {
  expect(DEFAULT_CONFIG.messageHold).toBe(30);
  expect(parseConfig("message-hold: 0\n").messageHold).toBe(0);
  expect(() => parseConfig("message-hold: -1\n")).toThrow(
    "message-hold must be a number of seconds, 0 or more, such as 30, not -1",
  );
});

test("mid-turn takes steer or notice, steer by default", () => {
  expect(DEFAULT_CONFIG.midTurn).toBe("steer");
  expect(parseConfig("mid-turn: notice\n").midTurn).toBe("notice");
  expect(() => parseConfig("mid-turn: off\n")).toThrow(
    'mid-turn must be steer or notice, not "off"',
  );
});

test("stale-days takes a number of days above 0, 7 by default", () => {
  expect(DEFAULT_CONFIG.staleDays).toBe(7);
  expect(parseConfig("stale-days: 0.5\n").staleDays).toBe(0.5);
  expect(() => parseConfig("stale-days: 0\n")).toThrow(
    "stale-days must be a number of days above 0, such as 7 or 0.5, not 0",
  );
});

test("scratch-dir names an absolute path or one from ~/", () => {
  expect(parseConfig("scratch-dir: /tmp/s/\n").scratchDir).toBe("/tmp/s");
  expect(parseConfig("scratch-dir: ~/scratch\n").scratchDir).toBe("~/scratch");
  for (const bad of ["scratch", "~", "/", "~other/x", "null"])
    expect(() => parseConfig(`scratch-dir: ${bad}\n`)).toThrow("scratch-dir");
});

test("notes-dir names an absolute path, one from ~/, or null", () => {
  expect(DEFAULT_CONFIG.notesDir).toBeNull();
  expect(parseConfig("notes-dir: /tmp/n/\n").notesDir).toBe("/tmp/n");
  expect(parseConfig("notes-dir: ~/org/n\n").notesDir).toBe("~/org/n");
  expect(parseConfig("notes-dir: null\n").notesDir).toBeNull();
  for (const bad of ["notes", "/", "~other/x", "3"])
    expect(() => parseConfig(`notes-dir: ${bad}\n`)).toThrow("notes-dir");
});

test("notes.todo-words reads as an org #+TODO line, with a done word", () => {
  expect(DEFAULT_CONFIG.notes.todoWords).toEqual({
    open: ["TODO"],
    done: ["DONE"],
  });
  const words = (value: string) =>
    parseConfig(`notes:\n  todo-words: ${value}\n`).notes.todoWords;
  expect(words("TODO NEXT WAIT REVIEW | MAYBE CANCELED DONE")).toEqual({
    open: ["TODO", "NEXT", "WAIT", "REVIEW"],
    done: ["MAYBE", "CANCELED", "DONE"],
  });
  expect(words("TODO WAIT(w@/!) FIXED")).toEqual({
    open: ["TODO", "WAIT"],
    done: ["FIXED"],
  });
  for (const bad of ["TODO |", "A | B | C", "''", "[TODO]"])
    expect(() => parseConfig(`notes:\n  todo-words: ${bad}\n`)).toThrow(
      "notes.todo-words",
    );
  expect(() => parseConfig("notes:\n  todo: TODO\n")).toThrow(
    "unknown key notes.todo",
  );
});

test("notes.copilot is on by default and takes true or false", () => {
  expect(DEFAULT_CONFIG.notes.copilot).toBe(true);
  expect(parseConfig("notes:\n  copilot: false\n").notes).toEqual({
    todoWords: DEFAULT_CONFIG.notes.todoWords,
    copilot: false,
  });
  expect(() => parseConfig("notes:\n  copilot: sometimes\n")).toThrow(
    "notes.copilot must be true or false",
  );
});

test("meta-repo names an absolute path and needs a profile meta", () => {
  expect(DEFAULT_CONFIG.metaRepo).toBeNull();
  const config = parseConfig(
    "meta-repo: /src/ama\nprofiles:\n  meta: {harness: codex}\n",
  );
  expect(config.metaRepo).toBe("/src/ama");
  expect(
    parseConfig("meta-repo: /src/ama/\nprofiles:\n  meta: {harness: pi}\n")
      .metaRepo,
  ).toBe("/src/ama");
  expect(config.profiles.meta?.harness).toBe("codex");
  expect(() => parseConfig("meta-repo: /src/ama\n")).toThrow(
    "meta-repo needs a profile meta",
  );
  expect(() => parseConfig("meta-repo: src/ama\n")).toThrow(
    "meta-repo must be the absolute path",
  );
});

test("readConfig gives the defaults for a missing file and throws for a broken one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "config-"));
  try {
    const file = join(dir, "config.yaml");
    expect(readConfig(file)).toEqual(DEFAULT_CONFIG);
    await writeFile(file, "machines: [{label: a, ssh: a, session: main}]\n");
    expect(readConfig(file).machines).toEqual([
      { label: "a", ssh: "a", session: "main", live: true },
    ]);
    await writeFile(file, "machines: nope\n");
    expect(() => readConfig(file)).toThrow("machines must be a list");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("the repo's config.yaml says the defaults, with every command of every page and its keys", async () => {
  const text = await Bun.file(
    new URL("../../config.yaml", import.meta.url),
  ).text();
  const config = parseConfig(text);
  expect({ ...config, keys: DEFAULT_CONFIG.keys }).toEqual(DEFAULT_CONFIG);
  // Each section's default keys by command. A command of the list and the
  // panel, such as stop, is one entry.
  const defaults = Object.fromEntries(
    Object.entries(TABLES).map(([section, table]) => [
      section,
      Object.fromEntries(
        table.flatMap((s) => s.commands.map((c) => [c.name, c.keys])),
      ),
    ]),
  );
  expect<object>(config.keys).toEqual(defaults);
  // keys.general lists each command that two or more sections have with the
  // same keys, and the sections list only the others.
  const keysOf = new Map<string, Set<string>>();
  for (const commands of Object.values(defaults))
    for (const [name, keys] of Object.entries(commands))
      keysOf.set(name, (keysOf.get(name) ?? new Set()).add(String(keys)));
  const shared = (name: string) =>
    Object.values(defaults).filter((commands) => Object.hasOwn(commands, name))
      .length > 1 && keysOf.get(name)?.size === 1;
  const { general, ...sections } = (
    Bun.YAML.parse(text) as { keys: Record<string, Record<string, unknown>> }
  ).keys;
  expect(Object.keys(general ?? {}).sort()).toEqual(
    [...keysOf.keys()].filter(shared).sort(),
  );
  for (const commands of Object.values(sections))
    expect(Object.keys(commands).filter(shared)).toEqual([]);
});

test("the watch applies each change, keeps the last good config on errors, and takes a missing file as the defaults until it shows up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  const file = join(dir, "config.yaml");
  const seen: [Config, string | null][] = [];
  const last = () => seen.at(-1);
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
  };
  await Bun.write(file, "max-width: {overview: 1800}\n");
  const stop = watchConfig(
    file,
    (config, error) => seen.push([config, error]),
    20,
  );
  try {
    // The first read happens at once.
    expect(last()).toEqual([width(1800), null]);

    // Editors save by writing a new file and renaming it over the old one.
    await Bun.write(`${file}.tmp`, "max-width: {overview: none}\n");
    await rename(`${file}.tmp`, file);
    await until(() => last()?.[0].maxWidth.overview === null);
    expect(last()).toEqual([width(null), null]);

    await Bun.write(file, "max-width: {overview: wide}\n");
    await until(() => last()?.[1] !== null);
    expect(last()?.[0]).toEqual(width(null));
    expect(last()?.[1]).toStartWith(`${file}: max-width.overview must be`);

    await rm(file);
    await until(() => last()?.[1] === null);
    expect(last()).toEqual([DEFAULT_CONFIG, null]);

    // A file that shows up later applies too.
    await Bun.write(file, "max-width: {overview: 1800}\n");
    await until(() => last()?.[0].maxWidth.overview === 1800);
    expect(last()).toEqual([width(1800), null]);
  } finally {
    stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the labels section holds rules, each with a label and a folder, a workspace, or both", () => {
  expect(parseConfig("").labels).toEqual({
    rules: [],
    ai: true,
    aiExclude: [],
  });
  const rules = parseConfig(`
labels:
  rules:
    - label: herdr
      folder: ~/projects/ai/herdr*
    - {label: infra, workspace: "infra*"}
    - {label: both, folder: /srv/app/, workspace: Deploy}
`).labels.rules;
  expect(rules).toHaveLength(3);
  const labels = (cwd: string | undefined, workspace?: string) =>
    ruleLabels(rules, cwd, workspace);

  // The folder itself, a folder under it, and the same on a Mac or as root.
  expect(labels("/home/sample/projects/ai/herdr-dashboard")).toEqual(["herdr"]);
  expect(labels("/Users/sample/projects/ai/herdr/src/page")).toEqual(["herdr"]);
  expect(labels("/root/projects/ai/herdr")).toEqual(["herdr"]);
  // The star stays within one folder name, and a name must match to its end.
  expect(labels("/home/sample/projects/ai/herd")).toEqual([]);
  expect(labels("/home/sample/projects/ai/x/herdr")).toEqual([]);
  expect(labels("/srv/projects/ai/herdr")).toEqual([]);
  expect(labels(undefined)).toEqual([]);
  // A workspace's whole name, in any case.
  expect(labels("/tmp", "Infra: terraform")).toEqual(["infra"]);
  expect(labels("/tmp", "my infra")).toEqual([]);
  // Both must match, and other characters of a pattern stand for themselves.
  expect(labels("/srv/app/api", "deploy")).toEqual(["both"]);
  expect(labels("/srv/app", "other")).toEqual([]);
  expect(labels("/srv/apps", "deploy")).toEqual([]);
  expect(
    ruleLabels(
      [
        { label: "dot", folder: "/a.b" },
        { label: "dot", workspace: "a+b (c)" },
      ],
      "/axb",
      "a+b (c)",
    ),
  ).toEqual(["dot"]);
  expect(ruleLabels([{ label: "dot", folder: "/a.b" }], "/axb", "")).toEqual(
    [],
  );
});

test("a bad labels section is refused with each problem", () => {
  for (const [text, problem] of [
    ["labels: 7", "labels must hold keys"],
    ["labels: {rule: []}", 'unknown key "labels.rule"'],
    ["labels: {rules: herdr}", "labels.rules must be a list"],
    ["labels: {rules: [herdr]}", "labels.rules[0]: a rule holds"],
    [
      "labels: {rules: [{label: Herdr, folder: /a}]}",
      "labels.rules[0]: a label holds",
    ],
    ["labels: {rules: [{label: none, folder: /a}]}", "labels.rules[0]:"],
    ["labels: {rules: [{label: a}]}", "give folder, workspace, or both"],
    [
      "labels: {rules: [{label: a, folder: /a}, {label: b, folder: projects}]}",
      "labels.rules[1]: folder must start with / or ~",
    ],
    ["labels: {rules: [{label: a, workspace: 7}]}", "workspace must be text"],
    ["labels: {rules: [{label: a, folder: /a, cwd: /b}]}", 'unknown key "cwd"'],
  ] as const) {
    expect(() => parseConfig(text)).toThrow(problem);
  }
});

test("labels.ai turns the AI's labels off, and labels.ai-exclude names labels that it never picks", () => {
  expect(
    parseConfig("labels:\n  ai: false\n  ai-exclude: [urgent, today]\n").labels,
  ).toEqual({ rules: [], ai: false, aiExclude: ["urgent", "today"] });
  expect(() => parseConfig("labels: {ai: yes please}")).toThrow(
    "labels.ai must be true or false",
  );
  for (const bad of ["urgent", "[Urgent]", "[none]", "[7]"])
    expect(() => parseConfig(`labels: {ai-exclude: ${bad}}`)).toThrow(
      "labels.ai-exclude: ",
    );
});

test("the app section sets the backend URL and the spellchecker's languages", () => {
  expect(DEFAULT_CONFIG.app).toEqual({
    url: null,
    spellcheck: ["en-US", "de-DE"],
  });
  expect(parseConfig("app:\n").app).toEqual(DEFAULT_CONFIG.app);
  expect(
    parseConfig(
      [
        "app:",
        "  url: https://storm.example.ts.net",
        "  spellcheck: [en-GB, fr]",
      ].join("\n"),
    ).app,
  ).toEqual({
    url: "https://storm.example.ts.net",
    spellcheck: ["en-GB", "fr"],
  });
  expect(
    parseConfig("app:\n  url: http://127.0.0.1:4781/\n  spellcheck: []\n").app,
  ).toEqual({
    url: "http://127.0.0.1:4781/",
    spellcheck: [],
  });
  expect(parseConfig("app:\n  url: null\n").app).toEqual(DEFAULT_CONFIG.app);
  for (const [text, problem] of [
    ["app: true", "app must hold keys"],
    [
      "app: {url: ftp://storm.example.ts.net}",
      "app.url must be an http or https URL",
    ],
    ["app: {url: javascript:alert(1)}", "app.url must be an http or https URL"],
    ["app: {url: file:///etc/passwd}", "app.url must be an http or https URL"],
    ["app: {url: not-a-url}", "app.url must be an http or https URL"],
    [
      "app: {url: https://user:pass@storm.example.ts.net}",
      "app.url must be an http or https URL without credentials",
    ],
    [
      'app: {url: "http://example.com/a b"}',
      "app.url must be an http or https URL",
    ],
    ["app: {url: 4781}", "app.url must be an http or https URL"],
    [
      "app: {spellcheck: en-US}",
      "app.spellcheck must be a list of language codes",
    ],
    [
      'app: {spellcheck: [""]}',
      "app.spellcheck must be a list of language codes",
    ],
    [
      "app: {spellcheck: [en_US]}",
      "app.spellcheck must be a list of language codes",
    ],
    [
      "app: {spellcheck: [7]}",
      "app.spellcheck must be a list of language codes",
    ],
    ["app: {zoom: 1}", 'unknown key "app.zoom"'],
  ] as const) {
    expect(() => parseConfig(text)).toThrow(problem);
  }
});

test("readAppSettings reads only the app section and ignores unknown keys elsewhere", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-app-settings-"));
  try {
    expect(readAppSettings(join(dir, "missing.yaml"))).toEqual(
      DEFAULT_CONFIG.app,
    );
    const file = join(dir, "config.yaml");
    await writeFile(
      file,
      [
        "future-key-from-newer-live-code: 123",
        "app:",
        "  url: https://storm.example.ts.net",
        "  spellcheck: [en-US]",
      ].join("\n"),
    );
    expect(readAppSettings(file)).toEqual({
      url: "https://storm.example.ts.net",
      spellcheck: ["en-US"],
    });
    await writeFile(file, "app:\n  url: ftp://bad\n");
    expect(() => readAppSettings(file)).toThrow("app.url must be");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("edit-config makes a missing config file from the template, keeps one that exists, and opens it", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-dashboard-config-"));
  const file = join(root, "herdr-dashboard", "config.yaml");
  const opened = join(root, "opened");
  const editor = `echo >>${opened}`;
  try {
    // The template holds comments alone, so it keeps the defaults.
    expect(parseConfig(CONFIG_TEMPLATE)).toEqual(DEFAULT_CONFIG);
    const made = await handleEditConfig(file, editor);
    expect(await made.json()).toEqual({ file, created: true });
    expect(await Bun.file(file).text()).toBe(CONFIG_TEMPLATE);
    await writeFile(file, "max-width: none\n");
    const again = await handleEditConfig(file, editor);
    expect(await again.json()).toEqual({ file, created: false });
    expect(await Bun.file(file).text()).toBe("max-width: none\n");
    expect(await Bun.file(opened).text()).toBe(`${file}\n${file}\n`);
    expect((await handleEditConfig(file, undefined)).status).toBe(409);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the routines section names the Telegram bot's token file and chat, the messages per day, the dashboard's address, and the approver", () => {
  expect(
    parseConfig(
      "routines:\n  telegram:\n    token-file: /run/secrets/telegram\n    chat: 123456789\n  messages-per-day: 5\n  dashboard: https://storm.example.ts.net:8443\n  approver:\n    model: opus\n    effort: high\n",
    ).routines,
  ).toEqual({
    share: 10,
    telegram: { tokenFile: "/run/secrets/telegram", chat: "123456789" },
    messagesPerDay: 5,
    dashboard: "https://storm.example.ts.net:8443",
    approver: { model: "opus", effort: "high" },
    keeper: { profile: null, model: null, effort: null },
    fresh: DEFAULT_CONFIG.routines.fresh,
    triage: DEFAULT_CONFIG.routines.triage,
    tidy: DEFAULT_CONFIG.routines.tidy,
    keep: DEFAULT_CONFIG.routines.keep,
  });
  expect(() =>
    parseConfig(
      "routines:\n  telegram:\n    token: abc\n    chat: hello\n  messages-per-day: -1\n  dashboard: http://storm/routines\n  approver: opus\n",
    ),
  ).toThrow(
    /routines\.telegram\.token".*routines\.telegram\.chat.*routines\.messages-per-day.*routines\.dashboard.*routines\.approver/,
  );
});

test("routines.new names what a routine without a keeper starts with, each key on its own", () => {
  const fresh = (text: string) =>
    parseConfig(`routines:\n  new:${text}\n`).routines.fresh;
  expect(fresh("\n    model: haiku\n    runs-per-day: 24")).toEqual({
    ...DEFAULT_CONFIG.routines.fresh,
    model: "haiku",
    runsPerDay: 24,
  });
  expect(fresh("\n    effort: null").effort).toBeNull();
  expect(fresh(" null")).toEqual(DEFAULT_CONFIG.routines.fresh);
  expect(() =>
    parseConfig(
      "routines:\n  new:\n    model: two words\n    dollars-per-run: 0\n    profile: claude\n",
    ),
  ).toThrow(
    /routines\.new\.model must be one word.*routines\.new\.dollars-per-run must be a number above 0.*unknown key "routines\.new\.profile"/,
  );
});

test("routines.keep names how long a closed run's agent stays by its verdict, and replaces the defaults as a whole", () => {
  const keep = (text: string) =>
    parseConfig(`routines:\n  keep:${text}\n`).routines.keep;
  const day = 86_400_000;
  expect(DEFAULT_CONFIG.routines.keep).toEqual({
    quiet: 7 * day,
    done: 30 * day,
    failed: 30 * day,
    unknown: 30 * day,
  });
  // A verdict left out keeps its agents for good.
  expect(keep("\n    quiet: 2d\n    done: 12h")).toEqual({
    quiet: 2 * day,
    done: day / 2,
  });
  expect(keep(" {}")).toEqual({});
  expect(keep(" null")).toEqual(DEFAULT_CONFIG.routines.keep);
  expect(() =>
    parseConfig(
      "routines:\n  keep:\n    quiet: a week\n    needs-you: 1d\n    fine: 1d\n",
    ),
  ).toThrow(
    /routines\.keep\.quiet must be a duration.*routines\.keep\.needs-you: a run that needs you is never forgotten.*unknown key "routines\.keep\.fine"/,
  );
});

test("routines.tidy names the model and the effort of a routine's tidy of memory.md, each key on its own", () => {
  const tidy = (text: string) =>
    parseConfig(`routines:\n  tidy:${text}\n`).routines.tidy;
  expect(DEFAULT_CONFIG.routines.tidy).toEqual({
    model: "sonnet",
    effort: "low",
  });
  expect(tidy("\n    model: gpt-6\n    effort: medium")).toEqual({
    model: "gpt-6",
    effort: "medium",
  });
  expect(tidy("\n    model: opus")).toEqual({ model: "opus", effort: "low" });
  expect(tidy(" null")).toEqual(DEFAULT_CONFIG.routines.tidy);
  expect(() =>
    parseConfig(
      "routines:\n  tidy:\n    model: --two\n    effort: null\n    harness: claude\n",
    ),
  ).toThrow(
    /routines\.tidy\.model must be one word.*routines\.tidy\.effort must be one word.*unknown key "routines\.tidy\.harness"/,
  );
  expect(() => parseConfig("routines:\n  tidy: opus\n")).toThrow(
    /routines\.tidy must hold keys/,
  );
});

test("routines.triage names the model and the effort of each routine's triage, as tidy does", () => {
  const triage = (text: string) =>
    parseConfig(`routines:\n  triage:${text}\n`).routines.triage;
  expect(DEFAULT_CONFIG.routines.triage).toEqual({
    model: "gpt-6-luna",
    effort: "low",
  });
  expect(triage("\n    model: haiku")).toEqual({
    model: "haiku",
    effort: "low",
  });
  expect(() => parseConfig("routines:\n  triage:\n    fast: true\n")).toThrow(
    /unknown key "routines\.triage\.fast"/,
  );
});

test("routines.keeper names how a new keeper starts, each key on its own", () => {
  const keeper = (text: string) =>
    parseConfig(`routines:\n  keeper:${text}\n`).routines.keeper;
  expect(
    keeper("\n    profile: codex\n    model: gpt-6\n    effort: medium"),
  ).toEqual({ profile: "codex", model: "gpt-6", effort: "medium" });
  expect(keeper("\n    model: opus")).toEqual({
    profile: null,
    model: "opus",
    effort: null,
  });
  expect(keeper(" null")).toEqual(DEFAULT_CONFIG.routines.keeper);
  expect(() =>
    parseConfig(
      "routines:\n  keeper:\n    profile: nobody\n    model: two words\n    effort: [high]\n    harness: claude\n",
    ),
  ).toThrow(
    /routines\.keeper\.model must be one word.*routines\.keeper\.effort must be one word.*unknown key "routines\.keeper\.harness".*routines\.keeper\.profile must name a profile/,
  );
  expect(() => parseConfig("routines:\n  keeper: opus\n")).toThrow(
    /routines\.keeper must hold keys/,
  );
});

test("live.snapshot-days sets how many days to keep old live code snapshots, 5 by default and 0 for active only", () => {
  expect(DEFAULT_CONFIG.live).toEqual({ snapshotDays: 5 });
  expect(parseConfig("live:\n  snapshot-days: 0\n").live).toEqual({
    snapshotDays: 0,
  });
  expect(parseConfig("live:\n  snapshot-days: 14\n").live).toEqual({
    snapshotDays: 14,
  });
  expect(parseConfig("live:\n  snapshot-days: 0.5\n").live).toEqual({
    snapshotDays: 0.5,
  });
  expect(parseConfig("live:\n").live).toEqual({ snapshotDays: 5 });
  for (const [text, problem] of [
    ["live: 5", "live must hold keys"],
    ["live: [5]", "live must hold keys"],
    ["live: {snapshot-days: -1}", "live.snapshot-days must be"],
    ["live: {snapshot-days: five}", "live.snapshot-days must be"],
    ["live: {snapshot-days: .inf}", "live.snapshot-days must be"],
    ["live: {snapshot-days: .nan}", "live.snapshot-days must be"],
    ["live: {keep: 5}", 'unknown key "live.keep"'],
  ] as const) {
    expect(() => parseConfig(`${text}\n`)).toThrow(problem);
  }
});
