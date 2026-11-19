#!/usr/bin/env bash
# ama, as Nix installs it. With a live commit (LIVE.org), it runs Bun on the
# commit's snapshot, which code/current under the state folder names. Without
# one, it runs the package's own build. src/live/code.ts keeps the folder.
code=${AMA_STATE_DIR:-$HOME/.local/state/all-my-agents}/code
if commit=$(readlink "$code/current") && [ -f "$code/$commit/src/main.ts" ]; then
  exec @bun@ "$code/$commit/src/main.ts" "$@"
fi
exec @build@ "$@"
