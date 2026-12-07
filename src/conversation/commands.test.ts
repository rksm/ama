import { expect, test } from "bun:test";
import {
  extractCallCommands,
  extractShellCommands,
  programOf,
} from "./commands.ts";

test("extractShellCommands parses simple commands, chains, pipes, and subcommands", () => {
  expect(extractShellCommands("rg -n badge src/")).toEqual(["rg"]);
  expect(extractShellCommands("git status --short && git diff --stat")).toEqual(
    ["git status", "git diff"],
  );
  expect(
    extractShellCommands("git -C /home/dev/shop --no-pager log -n 5"),
  ).toEqual(["git log"]);
  expect(extractShellCommands("rg 'foo|bar' src/ | head -n 20")).toEqual([
    "rg",
    "head",
  ]);
  expect(
    extractShellCommands("# in /home/dev/shop\nnpm test -- cart\necho done"),
  ).toEqual(["npm test", "echo"]);
  expect(
    extractShellCommands("systemctl --user restart all-my-agents"),
  ).toEqual(["systemctl restart"]);
  expect(extractShellCommands("bun -e 'console.log(1)'")).toEqual(["bun"]);
  expect(extractShellCommands("bun script.ts")).toEqual(["bun"]);
  expect(extractShellCommands("bun test src/view/stats.test.ts")).toEqual([
    "bun test",
  ]);
});

test("extractShellCommands strips setup boilerplate, env vars, wrappers, and subshells", () => {
  expect(extractShellCommands("cd /tmp/repo && cargo clippy")).toEqual([
    "cargo clippy",
  ]);
  expect(extractShellCommands("(cd /tmp/repo && git status)")).toEqual([
    "git status",
  ]);
  expect(extractShellCommands("cd /tmp/repo")).toEqual(["cd"]);
  expect(
    extractShellCommands(
      'set -euo pipefail\nexport FOO=1\nLC_ALL=C timeout 30s env -u BAR /usr/bin/rg "hello"',
    ),
  ).toEqual(["rg"]);
  expect(
    extractShellCommands(
      'nix develop -c bash -c "just check && bun test src/view/stats.test.ts"',
    ),
  ).toEqual(["just check", "bun test"]);
  expect(extractShellCommands('nix-shell --run "ama live apply"')).toEqual([
    "ama live",
  ]);
  expect(extractShellCommands("nix build .#default")).toEqual(["nix build"]);
  expect(extractShellCommands("sudo -u root journalctl -n 50")).toEqual([
    "journalctl",
  ]);
  expect(extractShellCommands("command -v rg && rg foo")).toEqual(["rg"]);
});

test("extractShellCommands skips heredoc bodies, redirections, comments, and control flow", () => {
  expect(
    extractShellCommands(
      "cat > notes.txt <<'EOF'\nretry three times\nrm -rf /fake\nEOF\ngit status",
    ),
  ).toEqual(["cat", "git status"]);
  expect(
    extractShellCommands(
      "python3 - <<-END\n\timport sys\n\tEND\n# trailing comment",
    ),
  ).toEqual(["python3"]);
  expect(
    extractShellCommands(
      'for f in a b; do\n  if [ -f "$f" ]; then\n    wc -l < "$f" 2>&1\n  fi\ndone',
    ),
  ).toEqual(["wc"]);
  expect(extractShellCommands("cat <<< 'hello world'")).toEqual(["cat"]);
});

test("extractCallCommands covers every harness shell tool and legacy Codex exec without double-counting repeated exec", () => {
  expect(extractCallCommands({ tool: "Bash", input: "git log -n 3" })).toEqual([
    "git log",
  ]);
  expect(
    extractCallCommands({ tool: "!", input: "git status --short" }),
  ).toEqual(["git status"]);
  expect(
    extractCallCommands({
      tool: "shell",
      input: "# in /repo\njust check",
    }),
  ).toEqual(["just check"]);
  expect(
    extractCallCommands({
      tool: "run_command",
      input: "ama agents --label ama",
    }),
  ).toEqual(["ama agents"]);
  expect(
    extractCallCommands({ tool: "bash", input: "identify logo.png" }),
  ).toEqual(["identify"]);
  expect(
    extractCallCommands({ tool: "run_terminal_command", input: "cargo test" }),
  ).toEqual(["cargo test"]);
  expect(extractCallCommands({ tool: "Read", input: "/tmp/a.ts" })).toEqual([]);

  // Legacy Codex exec (not repeated) extracts inner exec_command calls.
  expect(
    extractCallCommands({
      tool: "exec",
      input:
        'const r = await tools.exec_command({cmd: "ls src && rg foo"});\ntext(r.output);',
    }),
  ).toEqual(["ls", "rg"]);
  // Paginated Codex exec (repeated) is skipped because CommandExecution emits `shell`.
  expect(
    extractCallCommands({
      tool: "exec",
      input: 'const r = await tools.exec_command({cmd: "rg -n badge src"});',
      repeated: true,
    }),
  ).toEqual([]);
});

test("extractShellCommands counts both rtk / direnv exec and the commands they call", () => {
  expect(extractShellCommands("rtk git status --short")).toEqual([
    "rtk",
    "git status",
  ]);
  expect(extractShellCommands("rtk -v --skip-env git -C /repo diff")).toEqual([
    "rtk",
    "git diff",
  ]);
  expect(extractShellCommands("rtk rg foo src/")).toEqual(["rtk", "rg"]);
  expect(extractShellCommands("rtk proxy -- git log -n 5")).toEqual([
    "rtk",
    "git log",
  ]);
  expect(extractShellCommands("rtk bypass bun test")).toEqual([
    "rtk",
    "bun test",
  ]);
  expect(extractShellCommands('rtk run -c "just check && bun test"')).toEqual([
    "rtk",
    "just check",
    "bun test",
  ]);
  expect(extractShellCommands('rtk run --command="cargo clippy"')).toEqual([
    "rtk",
    "cargo clippy",
  ]);
  expect(
    extractShellCommands('rtk err --shell bash "cargo check && cargo test"'),
  ).toEqual(["rtk", "cargo check", "cargo test"]);
  expect(extractShellCommands("rtk test cargo test")).toEqual([
    "rtk",
    "cargo test",
  ]);
  // RTK's own meta subcommands count only `rtk`.
  expect(extractShellCommands("rtk gain")).toEqual(["rtk"]);
  expect(extractShellCommands("rtk discover")).toEqual(["rtk"]);
  expect(extractShellCommands("rtk --version")).toEqual(["rtk"]);

  // `direnv exec <dir> <cmd>...` counts both `direnv exec` and the inner command.
  expect(extractShellCommands("direnv exec . just check")).toEqual([
    "direnv exec",
    "just check",
  ]);
  expect(
    extractShellCommands(
      'direnv exec /tmp/proj bash -c "just fmt && just check"',
    ),
  ).toEqual(["direnv exec", "just fmt", "just check"]);
  expect(extractShellCommands("direnv exec . rtk git status")).toEqual([
    "direnv exec",
    "rtk",
    "git status",
  ]);
  expect(extractShellCommands("rtk direnv exec . just test")).toEqual([
    "rtk",
    "direnv exec",
    "just test",
  ]);
  expect(extractShellCommands("direnv allow")).toEqual(["direnv allow"]);
  expect(extractShellCommands("direnv exec .")).toEqual(["direnv exec"]);
});

test("programOf returns the leading program name", () => {
  expect(programOf("git status")).toBe("git");
  expect(programOf("rg")).toBe("rg");
  expect(programOf("nix build")).toBe("nix");
});
