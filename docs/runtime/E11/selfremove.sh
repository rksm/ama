#!/bin/bash
# selfremove.sh NAME LABEL MODE: runs a moment, then removes its own job with MODE (bootout or remove), logs what it sees.
log=$E11/$1.log
trap 'echo "TERM $(date +%s.%N)" >> "$log"' TERM
sleep 1
echo "before $(date +%s.%N)" >> "$log"
if [ "$3" = bootout ]; then launchctl bootout user/$(id -u)/$2; echo "bootout=$? $(date +%s.%N)" >> "$log"
else launchctl remove "$2"; echo "remove=$? $(date +%s.%N)" >> "$log"; fi
echo "end $(date +%s.%N)" >> "$log"
