#!/usr/bin/env bash
# just update-harnesses: moves the harnesses that the runners start, this
# flake's input llm-agents, to its newest commit, and the Claude Agent SDK to
# the release made for that Claude Code. It commits the update, runs the
# gate, puts the update live, and merges it into main. Robert's NixOS configs
# follow this flake's llm-agents, so the next switch brings the same versions
# to every machine (AGENTS.md, "Updating the harnesses").
#
# It works in a worktree of its own, next to the repo. When the gate fails,
# the worktree stays for the fix, and the next run goes on there.
set -euo pipefail

repo=$(git rev-parse --show-toplevel)
dir="$repo.update-harnesses"
packages=(claude-code codex pi antigravity-cli)
# The systems of Robert's machines, which take the packages from the cache.
systems=(x86_64-linux aarch64-darwin)

version() { nix eval --raw --inputs-from . "llm-agents#$1.version"; }
versions() { for p in "${packages[@]}"; do echo "$p $(version "$p")"; done; }
sdk_version() { bun -e 'console.log((await Bun.file("package.json").json()).dependencies["@anthropic-ai/claude-agent-sdk"])'; }
omni_version() { sed -n 's/^  version = "\([^"]*\)";/\1/p' nix/omnisession.nix | head -n 1; }
give_up() {
  echo "$1"
  cd "$repo"
  git worktree remove --force "$dir"
  exit 0
}

if [ ! -d "$dir" ]; then
  git worktree add --detach "$dir" live
  cd "$dir"
  before=$(versions)
  sdk_before=$(sdk_version)
  omni_before=$(omni_version)
  nix flake update llm-agents

  # Every machine takes these packages from numtide's cache. A commit that
  # the cache does not hold yet waits for a later run.
  for system in "${systems[@]}"; do
    for p in "${packages[@]}"; do
      path=$(nix eval --raw --inputs-from . "llm-agents#packages.$system.$p.outPath")
      nix path-info --store https://cache.numtide.com "$path" >/dev/null 2>&1 ||
        give_up "numtide's cache does not hold $p for $system yet. The harnesses stay as they are."
    done
  done

  # The SDK release that names this Claude Code as its own.
  claude=$(version claude-code)
  sdk=$(curl -fsS https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk |
    CLAUDE="$claude" bun -e '
      const { versions } = await Bun.stdin.json();
      const made = Object.keys(versions).filter(
        (v) => versions[v].claudeCodeVersion === process.env.CLAUDE,
      );
      console.log(made.at(-1) ?? "");
    ')
  [ -n "$sdk" ] ||
    give_up "No Claude Agent SDK names Claude Code $claude yet. The harnesses stay as they are."
  [ "$sdk" = "$sdk_before" ] ||
    bun add --exact --omit optional "@anthropic-ai/claude-agent-sdk@$sdk"

  # OmniSession: pinned in nix/omnisession.nix, used by ama and Robert's NixOS/macOS configs.
  nix/update-omnisession.sh
  omni=$(omni_version)

  git diff --quiet -- flake.lock package.json bun.lock nix/omnisession.nix &&
    give_up "The harnesses are up to date."

  # A new bun.lock changes the hash of node_modules, which the build names.
  if ! out=$(nix build --no-link .#default 2>&1); then
    hash=$(grep -o 'got: *sha256-[A-Za-z0-9+/=]*' <<<"$out" | head -n 1 | sed 's/got: *//')
    [ -n "$hash" ] || { echo "$out"; exit 1; }
    sed -i "s|outputHash = \"sha256-[^\"]*\";|outputHash = \"$hash\";|" nix/package.nix
  fi

  changes=$(join <(echo "$before" | sort) <(versions | sort) |
    awk '$2 != $3 { printf "- %s %s to %s\n", $1, $2, $3 }')
  [ "$sdk" = "$sdk_before" ] ||
    changes+=$'\n'"- the Claude Agent SDK $sdk_before to $sdk"
  [ "$omni" = "$omni_before" ] ||
    changes+=$'\n'"- omnisession $omni_before to $omni"
  git add flake.lock package.json bun.lock nix/package.nix nix/omnisession.nix
  git commit -q -F - <<EOF
Update the harnesses

$changes

just update-harnesses moved llm-agents to its newest commit that numtide's
cache holds, the Agent SDK to the release made for its Claude Code, and
omnisession to its newest GitHub release.
EOF
fi

cd "$dir"
[ -z "$(git status --porcelain)" ] ||
  { echo "Commit or drop the changes in $dir, then run just update-harnesses again."; exit 1; }

# The gate. The live checks run the real harnesses at the new versions. The
# other checks run the fake harness, which a version cannot change.
fail() {
  echo "$1 failed in $dir. Read AGENTS.md and 'ama skill live' there, fix it in"
  echo "that worktree, commit, and run just update-harnesses again."
  exit 1
}
just check || fail "just check"
just test || fail "just test"
nix build --no-link .#default .#omnisession || fail "nix build"
just live-harnesses || fail "just live-harnesses"

# The merge carries all of live. Work of others on it that main lacks needs
# every check first (AGENTS.md).
if [ -n "$(git rev-list main..live)" ]; then
  just checks || fail "just checks, for the work on live that main lacks,"
fi
ama live apply
ama live merge

cd "$repo"
git worktree remove "$dir"
echo "The harnesses are updated, live, and in main."
