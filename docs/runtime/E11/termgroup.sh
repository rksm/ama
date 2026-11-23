#!/bin/bash
# termgroup.sh NAME: a child that logs a SIGTERM, to see whom launchctl kill reaches.
log=$E11/$1.log
bash -c "trap 'echo child-TERM >> $log; exit 0' TERM; while :; do sleep 0.2; done" &
trap 'echo main-TERM >> "$log"; sleep 1; exit 0' TERM
while :; do wait; done
