#!/usr/bin/env bash
# run.sh <tag> <fake-mode> [sdk-seconds] [rtype]  (env passed through to the fake)
cd "$(dirname "$0")"
PY="/c/Users/arsla/Desktop/New folder/nvr-viewer/bridge/.venv/Scripts/python.exe"
rm -rf sdk_log
(CAP_MODE=serial "$PY" sdk_platform.py 17000 "${3:-15}" "${4:-0}" > "sdk_$1.out" 2>&1 &)
sleep 6
FAKE_SECONDS=$(( ${3:-15} + 15 )) timeout 90 node fake_recorder.mjs 17000 "$2" > "fake_$1.out" 2>&1
sleep 2
cp sdk_log/sdk_log.log "sdklog_$1.log" 2>/dev/null
