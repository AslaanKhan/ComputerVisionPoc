# Plan: a short, safe load test on the VM (not run; needs the owner's go-ahead)

**Why approval is needed:** every camera a test watches is one live stream from the recorder, over the office's upload. The test also asks the recordings API, which the app forwards to the recorder. Nothing is saved, played back or changed.

**What it measures:** live start time, stalls and errors per stream; recordings API answers and their time; CPU and memory of the app process and its go2rtc. Script: `nvr-viewer/scripts/load-test.js` (in the image under `/app/scripts`). It refuses any address but this computer's unless `--allow-remote` is given.

## Before

1. The owner approves a time slot: a **quiet hour**, when nobody at the offices is watching and nobody is uploading much (for example 07:00–08:00 IST, before work). About 15 minutes in all.
2. Both recorders are online (Home page, or `/nvr/api/nvrs/<id>/health`), and no export or other agent's job is running (`/var/lib/docker/volumes/nvr-viewer-data/_data/clips` is empty).
3. Baseline, on the VM: `sudo docker stats --no-stream`, `free -m`, `uptime`. Write them down.
4. Add a line to section 9 of `vm-footprint.md` (temporary container, no lasting change).

## How to run (on the VM, read only)

The test runs in a throwaway container from the image that is already there (no pull, no build), on the private network, with the host's process list so it can read the app's CPU and memory. The app accepts IP addresses as Host, so the container IP is used (the name `nvr-viewer` would be refused by the app's host check).

```bash
APP_IP=$(sudo docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' nvr-viewer)
APP_PID=$(sudo docker inspect -f '{{.State.Pid}}' nvr-viewer)     # "node src/server.js" (PID 1 in the container)
run() { sudo docker run --rm --network nvr-platform --pid host --memory 256m --cpus 1 --read-only \
          nvr-viewer:latest node scripts/load-test.js --url "http://$APP_IP:8787/nvr" --allow-remote --pid "$APP_PID" "$@"; }

run --viewers 1 --cameras 2 --quality sub --secs 60 --rec-every 0           # step 1
run --viewers 3 --cameras 2 --quality sub --secs 60 --rec-every 60          # step 2, only if step 1 is clean
run --viewers 3 --cameras 4 --quality sub --secs 90 --rec-every 60          # step 3, only if step 2 is clean
```

- `--nvr <id>` keeps a step on one recorder (e.g. `69ad3db5` Hikvision, `8bf6a946` CP Plus). Run the steps once per recorder rather than mixing, so a problem points at one recorder.
- Leave 2 minutes between steps (the app keeps unwatched sub streams 30 s; the recorder settles).
- **Upload cost:** sub streams are about 0.3–0.5 Mbit/s each, so step 3 is about 2 Mbit/s from one office for 90 s. Viewers do not add upload: the app shares one stream per camera among all viewers.
- **Recorder cost of `--rec-every 60`:** 3 viewers ask about once a minute each: status, a month calendar, one 1-hour search, in turn. That is a few searches per minute in all.
- Main streams (`--quality main`, ~1–2 Mbit/s each) only with a separate go-ahead.

## Stop at once if

- any stream error, or a stall over 3 s on the sub stream;
- a recorder drops (log: ISUP re-registers, or CP Plus Auto Connect reconnects: `sudo docker compose logs --since 5m nvr-viewer isup-gateway | grep -iE "register|disconnect|offline"`);
- app CPU average over 150 % of one core, app memory over 1 GB, or `free -m` under 1 GB available.

Ctrl-C stops the test container; `--rm` removes it.

## After

- `sudo docker stats --no-stream`, `free -m`: back to the baseline within a minute.
- Recorders still online, clips folder still empty, no new files in the volume.
- Results and the times of each step into section 9 of `vm-footprint.md`. Nothing to remove: the test container is gone and no image, volume or setting changed.

## Local numbers to compare with (dev PC, mock recorder, 2026-12-22)

These come from a mock recorder on the same PC (a Hikvision ISAPI stand-in with 3 cameras whose video is a live test encoder: 640×360 sub streams at about 430 kbit/s, 1080p/720p main streams), so they show the app's own cost (Node app + its go2rtc), not the recorders' upload or the internet. Windows 11, Node 24, go2rtc 1.11; CPU is % of one core, sampled every 2 s. Camera 3's sub stream stalls for 1.5 s every 15 s on purpose, which is the ~1.56 s "longest stall".

| Run | Streams played | First video (median / p90) | Longest stall (median / p90) | Per stream | App node CPU avg / max, RAM max | go2rtc CPU avg / max, RAM max |
|---|---|---|---|---|---|---|
| 2 × 3 sub, 60 s, rec-every 20 | 6/6 | 2136 / 2146 ms | 51 / 1562 ms | 419 kbit/s | 2.1 / 3.8 %, 33 MB | 2.7 / 5.2 %, 27 MB |
| 6 × 3 sub, 60 s, rec-every 20 | 18/18 | 1737 / 1748 ms | 208 / 1565 ms | 429 kbit/s | 2.9 / 5.8 %, 35 MB | 4.7 / 12.2 %, 44 MB |
| 15 × 3 sub, 60 s, rec-every 20 | 45/45 | 987 / 1830 ms | 92 / 1564 ms | 427 kbit/s | 4.4 / 7.6 %, 48 MB | 6.4 / 16.2 %, 67 MB |
| 5 × 3 main, 60 s, no API | 15/15 | 1055 / 2061 ms | 79 / 1315 ms | 1538 kbit/s | 2.1 / 4.6 %, 51 MB | 4.2 / 10.7 %, 41 MB |

- No live errors in any run. First video is mostly the wait for the next keyframe (2 s GOP in the test encoder); later viewers of an already-running stream start sooner.
- API: `/api/status` answered every time (median 3–11 ms). The recordings calendar and search calls got HTTP 502 because the mock recorder has no recordings search; those numbers only show the round trip, not a real search. On the VM they reach real recorders, which is why the plan above keeps them rare.
- Cost grows slowly with viewers: go2rtc fans out one camera stream to all viewers (one stream per camera from the recorder, whatever the number of viewers). On the 4-core VM, 45 sub-stream viewers would be roughly 10 % of one core for app + go2rtc by these numbers; the real limit is the VM's upload (45 × 0.43 Mbit/s ≈ 19 Mbit/s out) and the recorders' upload for the first viewer of each camera.
- Not covered locally: TLS through Caddy, real recorders' upload, CP Plus private video (transcoded per camera by the app), ISUP.
