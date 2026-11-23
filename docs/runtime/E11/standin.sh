#!/bin/bash
# E11 stand-in: logs its env and process tree facts, starts two children, logs a SIGTERM.
name=$1; log=$E11/$name.log
{ echo "start $(date +%s) pid=$$ ppid=$PPID pgid=$(ps -o pgid= -p $$ | tr -d ' ') manager=$(launchctl managername) cwd=$PWD"; env | sort | sed 's/^/env /'; } >> "$log"
trap 'echo "TERM $(date +%s) willshutdown=$(sysctl -n kern.willshutdown)" >> "$log"; exit 0' TERM
sleep 100000 &
echo "child-same-group $!" >> "$log"
/usr/bin/perl -e 'use POSIX; setsid(); exec "sleep","100001"' &
echo "child-setsid $!" >> "$log"
while :; do wait; done
