"""Forward collection: one full-resolution still per CP Plus camera every INTERVAL_S, for DAYS days.

The app has no recordings playback for CP Plus yet, so the past cannot be fetched; this builds the
set from now on. Each still is the app's own snapshot of the camera's main stream
(GET /nvrs/8bf6a946/snapshot/<main stream>): the next keyframe of a short-lived stream, as JPEG.
Nothing is written on the VM. Cameras are asked one at a time, GAP_S apart.

Resumable: the end time is kept in state/live-state.json, so a restart continues the same 7 days.
If every camera fails for FAILS_BEFORE_BACKOFF rounds in a row it slows to BACKOFF_S between rounds,
and it gives up after GIVE_UP_S without a single picture.

  run:    ..\\.venv\\Scripts\\python.exe live_collect.py [--days 7] [--interval 600]
  stop:   ..\\.venv\\Scripts\\python.exe live_collect.py --stop      (exits within a few seconds)
"""
from __future__ import annotations

import argparse
import io
import time
from datetime import datetime, timedelta, timezone

import requests
from PIL import Image

import vm

INTERVAL_S = 600
DAYS = 7
GAP_S = 5
TUNNEL_PORT = 18790
FAILS_BEFORE_BACKOFF = 3
BACKOFF_S = 1800
GIVE_UP_S = 24 * 3600
MIN_JPEG_BYTES = 10_000

STATE_FILE = vm.STATE / 'live-state.json'
DONE = vm.STATE / 'live-done.jsonl'
LOG = vm.STATE / 'live.log'
STOP = vm.STATE / 'STOP-live'
PID = vm.STATE / 'live.pid'
CAMS = vm.OUT / 'cameras.json'


def snap(api: vm.Api, cam_key: str, cam: dict) -> dict:
    nvr = cam_key.split(':')[0]
    t0 = time.time()
    res = api.raw(f"/nvrs/{nvr}/snapshot/{cam['main']}")
    if res.status_code != 200 or not res.headers.get('content-type', '').startswith('image/jpeg'):
        raise RuntimeError(f'{res.status_code} {res.text[:200]}')
    data = res.content
    img = Image.open(io.BytesIO(data))
    img.load()
    if len(data) < MIN_JPEG_BYTES:
        raise RuntimeError(f'picture too small ({len(data)} bytes)')
    at = int(time.time() * 1000)
    name = f"{cam['slug']}-{vm.stamp_of(at)}"
    dest = vm.FRAMES / f'{name}.jpg'
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.stem + '.tmp.jpg')
    tmp.write_bytes(data)                                   # the recorder's own JPEG, not re-encoded
    tmp.replace(dest)
    return {'cam': cam_key, 'name': name, 'at': at, 'size': len(data), 'width': img.width, 'height': img.height,
            'secs': round(time.time() - t0, 2)}


def sleep_until(deadline: float) -> bool:
    """Sleeps in short steps; False when a stop was asked for."""
    while time.time() < deadline:
        if STOP.exists():
            return False
        time.sleep(min(5.0, max(0.0, deadline - time.time())))
    return not STOP.exists()


def load_cams(api: vm.Api) -> dict:
    cams = {k: v for k, v in vm.camera_map(api, vm.CPPLUS, prefix='cp-').items() if v['main']}
    known = vm.load_json(CAMS) if CAMS.exists() else {}
    vm.save_json(CAMS, {**known, **cams})
    return cams


def run(interval: int, days: float) -> None:
    state = vm.load_json(STATE_FILE) if STATE_FILE.exists() else {}
    now = datetime.now(timezone.utc)
    ends = datetime.fromisoformat(state['ends']) if state.get('ends') else now + timedelta(days=days)
    if not state:
        vm.save_json(STATE_FILE, {'started': now.isoformat(timespec='seconds'), 'ends': ends.isoformat(timespec='seconds'),
                                  'interval_s': interval})
    vm.log(LOG, f'start: one picture per CP Plus camera every {interval}s until {ends:%Y-%m-%d %H:%M} UTC')
    api = vm.Api(TUNNEL_PORT)
    cams: dict = {}
    failed_rounds = 0
    last_ok = time.time()
    try:
        while datetime.now(timezone.utc) < ends and not STOP.exists():
            round_start = time.time()
            got = 0
            try:
                if not cams:
                    api.tunnel.start()
                    cams = load_cams(api)
                    vm.log(LOG, 'cameras:', ', '.join(f"{k}={v['slug']}({v['main']})" for k, v in cams.items()))
                for i, (key, cam) in enumerate(cams.items()):
                    if STOP.exists():
                        break
                    if i:
                        time.sleep(GAP_S)
                    try:
                        rec = snap(api, key, cam)
                        vm.append_jsonl(DONE, rec)
                        got += 1
                    except (RuntimeError, OSError, requests.RequestException) as err:
                        vm.log(LOG, f'{key} failed: {str(err)[:200]}')
            except Exception as err:                        # noqa: BLE001 - network gone, VM away: try next round
                vm.log(LOG, f'round failed: {type(err).__name__}: {str(err)[:200]}')
                cams = {}
            if got:
                failed_rounds, last_ok = 0, time.time()
            else:
                failed_rounds += 1
            total = sum(1 for _ in DONE.open(encoding='utf-8')) if DONE.exists() else 0
            vm.log(LOG, f'round: {got}/{len(cams)} pictures, {total} in all')
            if time.time() - last_ok > GIVE_UP_S:
                vm.log(LOG, 'STOPPING: no picture for 24 h')
                break
            wait = BACKOFF_S if failed_rounds >= FAILS_BEFORE_BACKOFF else interval
            if failed_rounds == FAILS_BEFORE_BACKOFF:
                vm.log(LOG, f'{failed_rounds} empty rounds; recorder health: {api.health(vm.CPPLUS)}; slowing to {BACKOFF_S}s')
            if not sleep_until(round_start + wait):
                break
    finally:
        api.tunnel.close()
        vm.log(LOG, 'end' + (' (stop file found)' if STOP.exists() else ''))
        PID.unlink(missing_ok=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--interval', type=int, default=INTERVAL_S)
    ap.add_argument('--days', type=float, default=DAYS)
    ap.add_argument('--stop', action='store_true', help='ask a running collector to stop')
    args = ap.parse_args()
    if args.stop:
        STOP.parent.mkdir(parents=True, exist_ok=True)
        STOP.write_text('stop', encoding='utf-8')
        print('Asked the live collector to stop; it exits within a few seconds.')
        return
    STOP.unlink(missing_ok=True)
    vm.write_pid(PID)
    run(args.interval, args.days)


if __name__ == '__main__':
    main()
