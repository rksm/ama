#!/usr/bin/env bash
# Wrapper for macOS launchd's dashboard agent (nix/module.nix): starts the
# server and, after a failed exit, runs rollback so code/current goes back to
# last-good (BRIEF.org, "The server across an apply"). A clean stop, such as
# launchctl kickstart -k during an apply, sends SIGTERM and changes nothing.
rollback=${AMA_ROLLBACK:-$(dirname "$0")/rollback}
stopping=0
trapped=0
child=
trap 'stopping=1; trapped=1; [ -n "$child" ] && kill -TERM "$child" 2>/dev/null' TERM INT
[ "$stopping" -eq 1 ] && exit 0
"$@" &
child=$!
[ "$stopping" -eq 1 ] && kill -TERM "$child" 2>/dev/null
while :; do
  trapped=0
  wait "$child"
  status=$?
  [ "$trapped" -eq 0 ] && break
  kill -0 "$child" 2>/dev/null || break
done
if [ "$status" -eq 0 ] || { [ "$stopping" -eq 1 ] && { [ "$status" -eq 143 ] || [ "$status" -eq 130 ]; }; }; then
  result=success
elif [ "$status" -gt 128 ]; then
  result=signal
else
  result=exit-code
fi
SERVICE_RESULT=$result "$rollback"
exit "$status"
