#!/usr/bin/env bash
# The service's ExecStopPost on Linux, and called by launchd-serve on macOS:
# after a failed run, it turns code/current back to last-good (BRIEF.org, "The
# server across an apply"), so a commit that crashes the server also goes back
# without an apply. Without last-good, the package's own build runs. A clean
# stop, such as an apply's restart, changes nothing.
code=${AMA_STATE_DIR:-$HOME/.local/state/all-my-agents}/code
[ "$SERVICE_RESULT" = success ] && exit 0
current=$(readlink "$code/current") || exit 0
if ! good=$(readlink "$code/last-good"); then
  rm -f "$code/current"
elif [ "$current" != "$good" ]; then
  ln -sfn "$good" "$code/current.rollback" && mv -T "$code/current.rollback" "$code/current"
else
  exit 0
fi
target=${good:-"the package's build"}
echo "ama: the service ended with $SERVICE_RESULT on $current, so it goes back to $target" >&2
