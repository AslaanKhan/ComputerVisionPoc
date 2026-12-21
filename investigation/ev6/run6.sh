#!/usr/bin/env bash
# run6.sh <tag> <TLS mode 0..4> [sdk-seconds] [rtype]  (other env passed through to the fake)
cd "$(dirname "$0")"
PY="/c/Users/arsla/Desktop/New folder/nvr-viewer/bridge/.venv/Scripts/python.exe"
rm -rf sdk_log
(TLS="$2" CAP_MODE=serial "$PY" sdk_platform6.py 17000 "${3:-8}" "${4:-0}" > "sdk_$1.out" 2>&1 &)
sleep 6
FAKE_SECONDS=$(( ${3:-8} + 20 )) timeout 90 node fake_recorder6.mjs 17000 dialback > "fake_$1.out" 2>&1
sleep 2
cp sdk_log/sdk_log.log "sdklog_$1.log" 2>/dev/null
