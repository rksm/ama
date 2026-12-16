#!/usr/bin/env bash
# Deploys the pushed main branch to this machine, or to the NixOS hosts that
# it names, through the flake input all-my-agents in /etc/nixos. It checks each host's config.yaml
# against the new code before the switch, and the service after it.
# Usage: nix/deploy.sh [HOST...]
set -euo pipefail

nixos=/etc/nixos
repo=$(git rev-parse --show-toplevel)
here=$(hostname)
hosts=("${@:-$here}")
# The tilde expands on each host.
# shellcheck disable=SC2088
config='~/.config/all-my-agents/config.yaml'

fail() {
  echo "deploy: $*" >&2
  exit 1
}

# Runs a shell command on HOST: here directly, elsewhere over SSH.
# shellcheck disable=SC2029
on() {
  if [ "$1" = "$here" ]; then sh -c "$2"; else ssh "$1" "$2"; fi
}

# Prints the service's invocation ID and the store path of its program.
service() {
  on "$1" "systemctl --user show -p InvocationID -p ExecStart --value all-my-agents" |
    sed -n 's/.*path=\([^ ]*\).*/\1/p; /^[0-9a-f]\{32\}$/p' | paste -sd ' '
}

lockedRev() {
  bun -e 'console.log((await Bun.file("/etc/nixos/flake.lock").json()).nodes["all-my-agents"].locked.rev)'
}

[ "$(uname)" = Linux ] || fail "this recipe deploys to NixOS only"
git -C "$nixos" diff --quiet -- flake.lock ||
  fail "$nixos/flake.lock has uncommitted changes"

# Until the switch starts, a failed check puts flake.lock back.
tmp=$(mktemp -d)
restoreLock=true
cleanup() {
  rm -rf "$tmp"
  if $restoreLock; then git -C "$nixos" checkout -q -- flake.lock; fi
}
trap cleanup EXIT

old=$(lockedRev)
(cd "$nixos" && nix flake update all-my-agents)
new=$(lockedRev)
git -C "$repo" fetch -q origin main
if [ "$old" = "$new" ]; then
  echo "flake.lock already names ${new:0:7}; switching anyway"
else
  echo "Deploying ${old:0:7}..${new:0:7} to ${hosts[*]}:"
  git -C "$repo" log --oneline "$old..$new"
fi

# The new code's own config check, run on each host's config.yaml. A file
# that fails it makes the new server run on the defaults: no auto summaries.
# A config.yaml that is no longer home-manager's link holds
# an edit that the switch would move aside to config.yaml.hm-backup.
git -C "$repo" archive "$new" src | tar -x -C "$tmp"
ln -s "$repo/node_modules" "$tmp/node_modules"
for host in "${hosts[@]}"; do
  on "$host" true || fail "$host: cannot reach it"
  on "$host" "[ ! -e $config ] || [ -L $config ]" ||
    fail "$host: $config is no longer home-manager's link; move its edits into ~/configs/all-my-agents first"
  on "$host" "[ ! -e $config ] || cat $config" |
    bun -e "
      import { parseConfig } from '$tmp/src/server/config.ts';
      try { parseConfig(await Bun.stdin.text()); }
      catch (err) { console.error(err.message); process.exit(1); }
    " || fail "$host: $config fails the new code's check"
done

declare -A before
for host in "${hosts[@]}"; do
  before[$host]=$(service "$host")
done

restoreLock=false
for host in "${hosts[@]}"; do
  if [ "$host" = "$here" ]; then
    (cd "$nixos" && just switch)
  else
    (cd "$nixos" && just switch-remote "$host")
  fi
done

if [ "$old" != "$new" ]; then
  names=$(IFS=,; echo "${hosts[*]}")
  git -C "$nixos" commit -q \
    -m "${names//,/, }: update all-my-agents to ${new:0:7}" \
    -m "$(git -C "$repo" log --format='- %s' "$old..$new")" \
    -- flake.lock
  echo "Committed flake.lock in $nixos (not pushed)"
fi

for host in "${hosts[@]}"; do
  # $USER expands on the target host.
  # shellcheck disable=SC2016
  linger=$(on "$host" 'loginctl show-user "$USER" -p Linger --value' || true)
  [ "$linger" = yes ] ||
    fail "$host: lingering is off ($linger); set users.users.<user>.linger = true"
  on "$host" "systemctl --user is-active -q ama-routine-tick.timer" ||
    fail "$host: ama-routine-tick.timer is not active; enable services.all-my-agents.agents.enable (or enable / routines.enable)"
  # A commit that leaves the package's files alone, such as one to the docs,
  # keeps the program, and the service keeps running.
  read -r oldId oldProgram <<<"${before[$host]}"
  read -r id program <<<"$(service "$host")"
  if [ -z "$program" ]; then
    # A machine without the dashboard's service, such as agent-1, gets only
    # ama and the tick timer: a dashboard on another machine runs it there over SSH.
    on "$host" "ama --help >/dev/null" || fail "$host: ama does not run"
    echo "$host: ama is on the PATH, ama-routine-tick.timer is active, and no dashboard runs there"
    continue
  fi
  if [ "$program" != "$oldProgram" ] && [ "$id" = "$oldId" ]; then
    fail "$host: the service did not restart with the new program"
  fi
  on "$host" "curl -sf --retry 20 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:4781/api/state" ||
    fail "$host: the service does not answer on port 4781"
  errors=$(on "$host" "journalctl --user _SYSTEMD_INVOCATION_ID=$id -o cat --no-pager | grep -F 'config.yaml: '" || true)
  [ -z "$errors" ] || fail "$host: the server runs on the defaults: $errors"
  echo "$host: all-my-agents runs ${new:0:7}"
done
