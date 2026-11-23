#!/bin/bash
# starter.sh NAME PLIST: bootstraps PLIST into user/501 from inside a job, logs the result, then sleeps.
log=$E11/$1.log
echo "starter manager=$(launchctl managername)" >> "$log"
out=$(launchctl bootstrap user/$(id -u) "$2" 2>&1); echo "starter bootstrap=$? $out" >> "$log"
exec sleep 100000
