#!/bin/sh
# Builds the gateway's build stage (compiler, SDK headers and libraries) and runs every unit
# test in it. No recorder is contacted: alarms, talk links and HTTP clients are all fakes.
# Run from isup-gateway/:  sh scripts/run-tests.sh
set -e
docker build --target build -t isup-gateway-build:local .
# Git Bash on Windows: give Docker a Windows path and stop MSYS rewriting "/g".
HOST_DIR=$(pwd -W 2>/dev/null || pwd)
MSYS_NO_PATHCONV=1 docker run --rm -v "$HOST_DIR:/g:ro" isup-gateway-build:local sh -c '
set -e
FLAGS="-std=c++17 -Wall -Wextra -Werror -pthread -I /g/src -I /g/tests -I /g/third_party"
SDK="-I /opt/isup/include/hikvision -L /opt/isup/lib -lHCISUPCMS -lHCISUPStream -lHCISUPAlarm -Wl,-rpath,/opt/isup/lib -Wl,--allow-shlib-undefined"
g++ $FLAGS /g/tests/events_test.cpp /g/src/events.cpp /g/src/events_api.cpp -o /tmp/events_test
g++ $FLAGS /g/tests/ws_talk_test.cpp /g/src/ws.cpp /g/src/g711.cpp /g/src/talk_core.cpp /g/src/events.cpp -o /tmp/ws_talk_test
g++ $FLAGS /g/tests/playback_time_test.cpp /g/src/playback.cpp $SDK -o /tmp/playback_time_test
g++ $FLAGS /g/tests/sdk_layout_test.cpp /g/src/alarm.cpp /g/src/events.cpp $SDK -o /tmp/sdk_layout_test
g++ $FLAGS /g/tests/log_safe_test.cpp -o /tmp/log_safe_test
/tmp/events_test
/tmp/ws_talk_test
/tmp/log_safe_test
cd /opt/isup/lib
/tmp/playback_time_test
/tmp/sdk_layout_test
'
