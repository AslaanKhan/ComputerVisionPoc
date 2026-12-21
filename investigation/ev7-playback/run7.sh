#!/usr/bin/env bash
# run7.sh <tag> <action: query|find|play|download|talk> [fake-seconds=45]
# Loopback only: the SDK listens on 127.0.0.1:17000 and the fake recorder dials it.
# Other env (TLS, WAIT_MS, PLAY_STEPS, NO_GUESS, MEDIA_FRAMES) passes through.
cd "$(dirname "$0")"
PY="/c/Users/arsla/Desktop/New folder/nvr-viewer/bridge/.venv/Scripts/python.exe"
mkdir -p runs
rm -rf sdk_log
("$PY" sdk_platform7.py "$2" 17000 > "runs/sdk_$1.out" 2>&1 &)
sleep 6
FAKE_SECONDS="${3:-45}" timeout 120 node fake_recorder7.mjs 17000 > "runs/fake_$1.out" 2>&1
sleep 3
cp sdk_log/sdk_log.log "runs/sdklog_$1.log" 2>/dev/null
echo "done $1"
