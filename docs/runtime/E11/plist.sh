#!/bin/bash
# plist.sh LABEL OUT PROGRAM ARGS... : prints a launchd plist
label=$1; out=$2; shift 2
args=""; for a in "$@"; do args="$args<string>$a</string>"; done
cat <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array>$args</array>
<key>EnvironmentVariables</key><dict><key>E11</key><string>$E11</string></dict>
<key>StandardOutPath</key><string>$out</string>
<key>StandardErrorPath</key><string>$out</string>
<key>RunAtLoad</key><true/>
</dict></plist>
P
