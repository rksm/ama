// Extracts shell commands run inside bash/shell/exec/run_command tool calls
// for the stats page (BRIEF.org, "Stats"). Pure TypeScript, no Bun or DOM APIs,
// so src/view/stats.ts can also import `programOf` and `SHELL_TOOLS`.

/** Tool names across all harnesses that execute shell commands directly. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set([
  "Bash", // Claude Code
  "!", // Claude Code user `!cmd`
  "shell", // Codex (CommandExecution, exec_command, shell_command)
  "bash", // Pi
  "run_command", // Antigravity
  "run_terminal_command", // Grok
  "exec_command", // raw Codex / harness switch
  "shell_command", // raw Codex / harness switch
]);

/** Shell setup and flow builtins omitted when a real command also runs. */
const SETUP_BUILTINS = new Set([
  "cd",
  "export",
  "unset",
  "set",
  "shopt",
  "local",
  "declare",
  "readonly",
  "typeset",
  "umask",
  "pushd",
  "popd",
  "true",
  "false",
  "return",
  "exit",
  "break",
  "continue",
  "shift",
  "trap",
  "source",
  ".",
]);

/** Shell syntax words stripped from the start of a command segment. */
const LEADING_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "!",
  "{",
  "(",
]);

/** Shell syntax words whose whole segment is a header or terminator, not a command. */
const SKIP_SEGMENTS = new Set([
  "for",
  "select",
  "case",
  "function",
  "fi",
  "done",
  "esac",
  "}",
  ")",
  ";;",
  "[",
  "[[",
  "test",
  ":",
]);

const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "dash", "fish"]);

/** RTK subcommands that wrap an arbitrary command passed after them. */
const RTK_EXEC_SUBS = new Set([
  "run",
  "bypass",
  "proxy",
  "err",
  "test",
  "summary",
]);

/** RTK's own built-in/meta subcommands (not external CLI commands to count separately). */
const RTK_OWN_SUBS = new Set([
  "init",
  "gain",
  "pipeline",
  "methods",
  "plugins",
  "tasks",
  "cc-economics",
  "config",
  "discover",
  "session",
  "telemetry",
  "llm-proxy",
  "learn",
  "recall",
  "pipe",
  "trust",
  "untrust",
  "verify",
  "hook-audit",
  "rewrite",
  "hook",
  "help",
  "read",
  "smart",
  "json",
  "deps",
  "log",
  "env",
]);

/**
 * CLIs where `<prog> <subcommand>` is much more informative than `<prog>` alone.
 * Each entry lists flags that consume the following argument before the subcommand.
 */
const SUBCOMMAND_TOOLS: Record<string, ReadonlySet<string>> = {
  git: new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
  ]),
  ama: new Set([
    "--url",
    "--machine",
    "--session",
    "--format",
    "--config",
    "--state-dir",
  ]),
  gh: new Set(["-R", "--repo"]),
  jj: new Set(["-R", "--repository", "--config", "--at-operation"]),
  just: new Set([
    "-f",
    "--justfile",
    "-d",
    "--working-directory",
    "--set",
    "--dotenv-path",
    "--dotenv-filename",
  ]),
  bun: new Set([
    "--cwd",
    "-c",
    "--config",
    "--env-file",
    "-e",
    "--eval",
    "-p",
    "--print",
  ]),
  cargo: new Set(["-C", "--manifest-path", "--target-dir", "--config"]),
  nix: new Set(["--extra-experimental-features", "--option"]),
  npm: new Set(["-C", "--prefix"]),
  pnpm: new Set(["-C", "--dir", "--filter", "-F"]),
  yarn: new Set(["--cwd"]),
  docker: new Set(["-H", "--host", "--context", "--config"]),
  podman: new Set(["-H", "--host", "--context", "--config"]),
  kubectl: new Set(["-n", "--namespace", "--context", "--kubeconfig"]),
  systemctl: new Set(["-H", "--host", "-M", "--machine", "--root"]),
  launchctl: new Set([]),
  tmux: new Set(["-L", "-S", "-f"]),
  herdr: new Set(["-s", "--session", "--socket"]),
  go: new Set([]),
  rustup: new Set([]),
  uv: new Set(["--directory", "--project", "--python"]),
  pip: new Set([]),
  pip3: new Set([]),
  tailscale: new Set([]),
  linear: new Set([]),
  cf: new Set([]),
  ramp: new Set([]),
  slackcli: new Set([]),
  "agent-browser": new Set(["--session", "--profile"]),
  "firefox-cli": new Set([]),
  "ast-outline": new Set([]),
  direnv: new Set([]),
  brew: new Set([]),
  apt: new Set([]),
  "apt-get": new Set([]),
  "nixos-rebuild": new Set(["--flake", "--target-host", "--build-host"]),
  "home-manager": new Set(["--flake"]),
};

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const VALID_PROG = /^[A-Za-z0-9._@+-][A-Za-z0-9._:@+-]*$/;
const VALID_SUB = /^[A-Za-z][A-Za-z0-9:_-]{0,30}$/;
const PURE_DIGITS = /^\d+$/;
const MAX_DEPTH = 4;

/** The program portion of a command key (`"git status"` -> `"git"`). */
export function programOf(command: string): string {
  const space = command.indexOf(" ");
  return space === -1 ? command : command.slice(0, space);
}

/**
 * Extracts shell commands from a tool call. Handles all harnesses' shell tools
 * (`Bash`, `shell`, `run_command`, `bash`, `run_terminal_command`, `!`) and
 * non-repeated legacy Codex `exec` scripts calling `exec_command`/`shell_command`.
 */
export function extractCallCommands(call: {
  tool: string;
  input: string;
  repeated?: boolean;
}): string[] {
  if (!call.input) return [];
  if (SHELL_TOOLS.has(call.tool)) return extractShellCommands(call.input);
  // Paginated Codex `exec` calls are marked `repeated: true` because their inner
  // commands already emit separate `shell` (`CommandExecution`) items.
  if (call.tool === "exec" && !call.repeated) {
    return extractExecScriptCommands(call.input);
  }
  return [];
}

const EXEC_CMD_RE =
  /\b(?:exec_command|shell_command)\s*\(\s*\{[^}]*?\b(?:cmd|command)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g;

/** Unquotes a JS string literal (`"..."`, `'...'`, or static `` `...` ``). */
function unquoteJs(literal: string): string {
  const quote = literal[0];
  const inner = literal.slice(1, -1);
  if (quote === '"') {
    try {
      return JSON.parse(literal) as string;
    } catch {
      return inner;
    }
  }
  return inner.replace(/\\(.)/g, (_, c: string) =>
    c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c,
  );
}

function extractExecScriptCommands(script: string): string[] {
  const out: string[] = [];
  for (const match of script.matchAll(EXEC_CMD_RE)) {
    const literal = match[1];
    if (!literal) continue;
    out.push(...extractShellCommands(unquoteJs(literal)));
  }
  return out;
}

interface Token {
  text: string;
  quoted: boolean;
}

interface Heredoc {
  delim: string;
  stripTabs: boolean;
}

/**
 * Splits a shell script into simple command word lists, skipping comments,
 * heredoc bodies, and redirection targets.
 */
function splitSegments(script: string): Token[][] {
  const segments: Token[][] = [];
  let cur: Token[] = [];
  let word = "";
  let inWord = false;
  let wordQuoted = false;
  let skipNextWord = false;
  let pendingHeredoc: { stripTabs: boolean } | null = null;
  const heredocs: Heredoc[] = [];

  const flushWord = () => {
    if (!inWord) return;
    if (pendingHeredoc) {
      heredocs.push({ delim: word, stripTabs: pendingHeredoc.stripTabs });
      pendingHeredoc = null;
    } else if (skipNextWord) {
      skipNextWord = false;
    } else {
      cur.push({ text: word, quoted: wordQuoted });
    }
    word = "";
    inWord = false;
    wordQuoted = false;
  };

  const flushSeg = () => {
    flushWord();
    skipNextWord = false;
    pendingHeredoc = null;
    if (cur.length > 0) {
      segments.push(cur);
      cur = [];
    }
  };

  const len = script.length;
  let i = 0;

  const consumeHeredocs = () => {
    while (heredocs.length > 0 && i < len) {
      const hd = heredocs.shift();
      if (!hd) break;
      while (i < len) {
        let nl = script.indexOf("\n", i);
        if (nl === -1) nl = len;
        let line = script.slice(i, nl).replace(/\r$/, "");
        if (hd.stripTabs) line = line.replace(/^\t+/, "");
        i = nl < len ? nl + 1 : len;
        if (line === hd.delim) break;
      }
    }
  };

  while (i < len) {
    const ch = script[i] ?? "";

    // Line continuation outside single quotes.
    if (ch === "\\" && script[i + 1] === "\n") {
      i += 2;
      continue;
    }

    // Newline ends the current segment and starts any queued heredoc bodies.
    if (ch === "\n") {
      flushSeg();
      i++;
      if (heredocs.length > 0) consumeHeredocs();
      continue;
    }

    // Comment outside a word runs until end of line.
    if (ch === "#" && !inWord) {
      while (i < len && script[i] !== "\n") i++;
      continue;
    }

    // Whitespace separates words.
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      i++;
      continue;
    }

    // Single-quoted string (literal).
    if (ch === "'") {
      inWord = true;
      wordQuoted = true;
      i++;
      while (i < len && script[i] !== "'") {
        word += script[i];
        i++;
      }
      if (i < len) i++;
      continue;
    }

    // Double-quoted string.
    if (ch === '"') {
      inWord = true;
      wordQuoted = true;
      i++;
      while (i < len && script[i] !== '"') {
        if (script[i] === "\\" && i + 1 < len) {
          const next = script[i + 1] ?? "";
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            word += next;
            i += 2;
            continue;
          }
        }
        word += script[i];
        i++;
      }
      if (i < len) i++;
      continue;
    }

    // Backslash escape outside quotes.
    if (ch === "\\" && i + 1 < len) {
      inWord = true;
      word += script[i + 1];
      i += 2;
      continue;
    }

    // Subshell parens outside quotes: `(cd a && git status)`.
    if (ch === "(" && !inWord) {
      i++;
      continue;
    }
    if (ch === ")" && !word.includes("(")) {
      flushSeg();
      i++;
      continue;
    }

    // Command separators: ;, ;;, &&, ||, |, |&, & (but not &> / &>> redirections).
    if (ch === ";") {
      flushSeg();
      i += script[i + 1] === ";" ? 2 : 1;
      continue;
    }
    if (ch === "|") {
      flushSeg();
      i += script[i + 1] === "|" || script[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      if (script[i + 1] === ">") {
        flushWord();
        i += script[i + 2] === ">" ? 3 : 2;
        skipNextWord = true;
        continue;
      }
      flushSeg();
      i += script[i + 1] === "&" ? 2 : 1;
      continue;
    }

    // Redirections: <, <<, <<-, <<<, <&, <>, >, >>, >|, >& (with optional leading fd digits).
    if (ch === "<" || ch === ">") {
      if (inWord && !wordQuoted && PURE_DIGITS.test(word)) {
        // Leading file descriptor like `2>&1` or `1>/dev/null`: discard fd token.
        word = "";
        inWord = false;
      } else {
        flushWord();
      }
      const next = script[i + 1];
      const next2 = script[i + 2];
      if (ch === "<" && next === "<" && next2 === "<") {
        i += 3;
        skipNextWord = true;
      } else if (ch === "<" && next === "<") {
        const stripTabs = next2 === "-";
        i += stripTabs ? 3 : 2;
        pendingHeredoc = { stripTabs };
      } else if (next === "&") {
        // `>&1` / `>&-` / `<&0` / `>& file`
        i += 2;
        if (i < len && script[i] !== " " && script[i] !== "\t") {
          while (i < len && !/[\s;|&<>]/.test(script[i] ?? "")) {
            i++;
          }
        } else {
          skipNextWord = true;
        }
      } else if (
        next === ch ||
        (ch === ">" && next === "|") ||
        (ch === "<" && next === ">")
      ) {
        i += 2;
        skipNextWord = true;
      } else {
        i += 1;
        skipNextWord = true;
      }
      continue;
    }

    inWord = true;
    word += ch;
    i++;
  }

  flushSeg();
  return segments;
}

/** Normalizes a binary token (basename, validity check) or returns null for noise. */
function normalizeProg(raw: string): string | null {
  if (!raw || raw.startsWith("-") || raw.startsWith("$") || raw.includes("="))
    return null;
  const slash = raw.lastIndexOf("/");
  const base = slash === -1 ? raw : raw.slice(slash + 1);
  if (
    !base ||
    base === "." ||
    base === ".." ||
    base.length > 60 ||
    PURE_DIGITS.test(base) ||
    !VALID_PROG.test(base)
  ) {
    return null;
  }
  return base;
}

/** Extracts commands from a single shell script (recursing into `bash -c` etc.). */
export function extractShellCommands(script: string, depth = 0): string[] {
  if (depth > MAX_DEPTH || !script.trim()) return [];
  const all: string[] = [];
  for (const tokens of splitSegments(script)) {
    all.push(...extractFromWords(tokens, depth));
  }
  const real = all.filter((c) => !SETUP_BUILTINS.has(c));
  if (real.length > 0) return real;
  // Keep `cd` only when a call ran `cd` and nothing else.
  return all.filter((c) => c === "cd");
}

/** Resolves a single command segment's words, unwrapping env/sudo/timeout/nix/bash wrappers. */
function extractFromWords(tokens: readonly Token[], depth: number): string[] {
  if (depth > MAX_DEPTH) return [];
  let idx = 0;

  // Strip leading syntax keywords and env var assignments.
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) break;
    if (!tok.quoted && LEADING_KEYWORDS.has(tok.text)) {
      idx++;
      continue;
    }
    if (!tok.quoted && ENV_ASSIGN.test(tok.text)) {
      idx++;
      continue;
    }
    break;
  }

  // Unwrap wrapper commands up to a bounded number of hops.
  for (let hops = 0; hops < 6 && idx < tokens.length; hops++) {
    const tok = tokens[idx];
    if (!tok) return [];
    if (!tok.quoted && SKIP_SEGMENTS.has(tok.text)) return [];
    const prog = normalizeProg(tok.text);
    if (!prog) return [];

    if (prog === "env") {
      let j = idx + 1;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "--") {
          j++;
          break;
        }
        if (
          a === "-u" ||
          a === "-C" ||
          a === "-S" ||
          a === "--unset" ||
          a === "--chdir"
        ) {
          j += 2;
          continue;
        }
        if (a.startsWith("-") || ENV_ASSIGN.test(a)) {
          j++;
          continue;
        }
        break;
      }
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return ["env"];
    }

    if (prog === "sudo") {
      let j = idx + 1;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "--") {
          j++;
          break;
        }
        if (/^-[ugChprtTU]$/.test(a)) {
          j += 2;
          continue;
        }
        if (a.startsWith("-") || ENV_ASSIGN.test(a)) {
          j++;
          continue;
        }
        break;
      }
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return ["sudo"];
    }

    if (prog === "timeout") {
      let j = idx + 1;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "--") {
          j++;
          break;
        }
        if (
          a === "-k" ||
          a === "-s" ||
          a === "--kill-after" ||
          a === "--signal"
        ) {
          j += 2;
          continue;
        }
        if (a.startsWith("-")) {
          j++;
          continue;
        }
        break;
      }
      // Skip duration argument.
      j++;
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return ["timeout"];
    }

    if (prog === "time" || prog === "nohup") {
      let j = idx + 1;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "--") {
          j++;
          break;
        }
        if (
          prog === "time" &&
          (a === "-f" || a === "-o" || a === "--format" || a === "--output")
        ) {
          j += 2;
          continue;
        }
        if (a.startsWith("-")) {
          j++;
          continue;
        }
        break;
      }
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return [prog];
    }

    if (prog === "nice") {
      let j = idx + 1;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "-n" || a === "--adjustment") {
          j += 2;
          continue;
        }
        if (a.startsWith("-")) {
          j++;
          continue;
        }
        break;
      }
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return ["nice"];
    }

    if (prog === "stdbuf") {
      let j = idx + 1;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "-i" || a === "-o" || a === "-e") {
          j += 2;
          continue;
        }
        if (a.startsWith("-")) {
          j++;
          continue;
        }
        break;
      }
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return ["stdbuf"];
    }

    if (prog === "exec") {
      let j = idx + 1;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "--") {
          j++;
          break;
        }
        if (a === "-a") {
          j += 2;
          continue;
        }
        if (a.startsWith("-")) {
          j++;
          continue;
        }
        break;
      }
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return [];
    }

    if (prog === "command") {
      let j = idx + 1;
      let queryOnly = false;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "--") {
          j++;
          break;
        }
        if (a === "-v" || a === "-V") queryOnly = true;
        if (a.startsWith("-")) {
          j++;
          continue;
        }
        break;
      }
      if (queryOnly) return [];
      if (j < tokens.length) {
        idx = j;
        continue;
      }
      return [];
    }

    if (prog === "nix") {
      const sub = tokens[idx + 1]?.text;
      if (sub === "develop" || sub === "shell") {
        let unwrapped = false;
        for (let j = idx + 2; j < tokens.length - 1; j++) {
          const a = tokens[j]?.text ?? "";
          if (a === "-c" || a === "--command") {
            idx = j + 1;
            unwrapped = true;
            break;
          }
        }
        if (unwrapped) continue;
      }
      break;
    }

    if (prog === "nix-shell") {
      for (let j = idx + 1; j < tokens.length - 1; j++) {
        const a = tokens[j]?.text ?? "";
        if (a === "--run" || a === "--command") {
          const inner = tokens[j + 1]?.text ?? "";
          const nested = extractShellCommands(inner, depth + 1);
          return nested.length ? nested : ["nix-shell"];
        }
      }
      return ["nix-shell"];
    }

    if (SHELL_WRAPPERS.has(prog)) {
      let j = idx + 1;
      let hasC = false;
      while (j < tokens.length) {
        const a = tokens[j]?.text ?? "";
        if (a === "--") {
          j++;
          break;
        }
        if (a === "-o" || a === "+o") {
          j += 2;
          continue;
        }
        if (a === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) {
          hasC = true;
          j++;
          continue;
        }
        if (a.startsWith("-") || a.startsWith("+")) {
          j++;
          continue;
        }
        break;
      }
      if (hasC && j < tokens.length) {
        const inner = tokens[j]?.text ?? "";
        const nested = extractShellCommands(inner, depth + 1);
        return nested.length ? nested : [prog];
      }
      return [prog];
    }

    break;
  }

  const head = tokens[idx];
  if (!head || (!head.quoted && SKIP_SEGMENTS.has(head.text))) return [];
  const prog = normalizeProg(head.text);
  if (!prog) return [];

  // `rtk` proxies commands to compress output: count `rtk` itself AND the command it calls.
  if (prog === "rtk") {
    return ["rtk", ...extractRtkInner(tokens, idx + 1, depth)];
  }

  // `direnv exec <dir> <cmd> [args...]`: count `direnv exec` AND the command it calls.
  if (prog === "direnv") {
    let j = idx + 1;
    while (j < tokens.length && (tokens[j]?.text ?? "").startsWith("-")) {
      if (tokens[j]?.text === "--") {
        j++;
        break;
      }
      j++;
    }
    const sub = tokens[j]?.text ?? "";
    if (sub === "exec") {
      let k = j + 1;
      if (tokens[k]?.text === "--") k++;
      // Skip `<dir>` argument, then extract `<cmd> [args...]`.
      k++;
      return k < tokens.length
        ? ["direnv exec", ...extractFromWords(tokens.slice(k), depth + 1)]
        : ["direnv exec"];
    }
  }

  const argFlags = SUBCOMMAND_TOOLS[prog];
  if (!argFlags) return [prog];

  // Look for the first non-flag subcommand token.
  let j = idx + 1;
  while (j < tokens.length) {
    const a = tokens[j]?.text ?? "";
    if (a === "--") return [prog];
    if (a.startsWith("-")) {
      if (!a.includes("=") && argFlags.has(a)) j += 2;
      else j++;
      continue;
    }
    if (VALID_SUB.test(a)) return [`${prog} ${a}`];
    return [prog];
  }
  return [prog];
}

/** Extracts the inner command invoked via `rtk [options] <cmd> ...`. */
function extractRtkInner(
  tokens: readonly Token[],
  start: number,
  depth: number,
): string[] {
  let j = start;
  while (j < tokens.length) {
    const a = tokens[j]?.text ?? "";
    if (a === "--") {
      j++;
      break;
    }
    if (a.startsWith("-")) {
      j++;
      continue;
    }
    break;
  }
  if (j >= tokens.length) return [];
  const sub = tokens[j]?.text ?? "";
  if (RTK_OWN_SUBS.has(sub)) return [];

  if (RTK_EXEC_SUBS.has(sub)) {
    let k = j + 1;
    let shellMode = false;
    while (k < tokens.length) {
      const a = tokens[k]?.text ?? "";
      if (a === "--") {
        k++;
        break;
      }
      if (sub === "run" && (a === "-c" || a === "--command")) {
        const script = tokens[k + 1]?.text ?? "";
        return script ? extractShellCommands(script, depth + 1) : [];
      }
      if (sub === "run" && a.startsWith("--command=")) {
        const script = a.slice("--command=".length);
        return script ? extractShellCommands(script, depth + 1) : [];
      }
      if (a === "--shell") {
        shellMode = true;
        k += 2;
        continue;
      }
      if (a.startsWith("--shell=")) {
        shellMode = true;
        k++;
        continue;
      }
      if (a.startsWith("-")) {
        k++;
        continue;
      }
      break;
    }
    if (k >= tokens.length) return [];
    if (shellMode && sub !== "run") {
      return extractShellCommands(tokens[k]?.text ?? "", depth + 1);
    }
    return extractFromWords(tokens.slice(k), depth + 1);
  }

  return extractFromWords(tokens.slice(j), depth + 1);
}
