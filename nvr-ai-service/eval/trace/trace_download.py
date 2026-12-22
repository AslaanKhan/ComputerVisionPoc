"""Long Hikvision recordings for the tracing simulation: one export per camera per window.

Uses only the app's own "save recording" API, like collect/playback_collect.py (whose vm.py it reuses):
POST /nvrs/<id>/exports, POST /clips/<id>/stop, GET /clips/<id>/file, DELETE /clips/<id>.

- ISUP playback is real time (ffmpeg -re in the deployed app) and main stream only, so a 25 min window
  takes 25 min of wall time; WORKERS cameras run at once (each on its own SSH tunnel).
- Export-loop workaround (bug on the deployed app): ask for a longer window (len + PAD, at most 30 min)
  and stop the export once the wanted length has run, so the playback never reaches its end.
- Refuses to start while the footage collector runs. Stops when the recorder is not online or the VM
  has under 5 GB free. Every export is deleted from the VM after download (and on any failure).
- Video goes to nvr-lab-testset/trace-sim/video/<day>/ on this PC only.

  run:   ..\\.venv\\Scripts\\python.exe trace_download.py --day 2026-12-21 --windows 09:40-10:05,13:05-13:30 --cams 1,16,17
  stop:  ..\\.venv\\Scripts\\python.exe trace_download.py --stop     (finishes the exports in flight)
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path

import av
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'collect'))
import vm  # noqa: E402

OUT = vm.ROOT / 'nvr-lab-testset' / 'trace-sim'
VIDEO = OUT / 'video'
STATE = OUT / 'state'
DONE = STATE / 'download-done.jsonl'
INFLIGHT = STATE / 'download-inflight.json'
LOG = STATE / 'download.log'
STOP = STATE / 'STOP-download'
PID = STATE / 'download.pid'
COLLECTOR_PID = vm.STATE / 'playback.pid'

WORKERS = 3
TUNNEL_PORTS = (18791, 18792, 18793)
MAX_EXPORT_S = 30 * 60
PAD_S = 240                  # asked beyond the wanted length so the playback never reaches its end
START_SLACK_S = 25           # wall time added for the playback to start sending
POLL_S = 30
MIN_VM_FREE = 5 * 1024 ** 3
MIN_CLIP_BYTES = 200_000
FAILS_BEFORE_STOP = 4
BUSY_RETRIES = 40
CHUNK_PAD_S = 90             # a chunk asks for this much more than it records
MIN_MEDIA_SHARE = 0.6        # media shorter than this share of the wall time: the playback restarted (loop)


def pid_alive(pid: int) -> bool:
    out = subprocess.run(['tasklist', '/FI', f'PID eq {pid}', '/NH'], capture_output=True, text=True).stdout
    return str(pid) in out


def collector_running() -> bool:
    if not COLLECTOR_PID.exists():
        return False
    try:
        return pid_alive(int(COLLECTOR_PID.read_text().strip()))
    except ValueError:
        return False


def media_seconds(path: Path) -> float:
    with av.open(str(path)) as box:
        if box.duration:
            return box.duration / 1_000_000
        stream = box.streams.video[0]
        return float(stream.duration * stream.time_base) if stream.duration else 0.0


class Runner:
    def __init__(self, cams: dict, jobs: list[dict]):
        self.cams, self.queue = cams, jobs
        self.lock = threading.Lock()
        self.busy: set[str] = set()
        self.inflight: dict[str, dict] = json.loads(INFLIGHT.read_text()) if INFLIGHT.exists() else {}
        self.fails = 0
        self.halt = threading.Event()
        self.reason = ''

    def stop(self, reason: str) -> None:
        if not self.halt.is_set():
            self.reason = reason
            vm.log(LOG, 'STOPPING:', reason)
        self.halt.set()

    def should_stop(self) -> bool:
        if STOP.exists():
            self.stop('stop file found')
        return self.halt.is_set()

    def take(self) -> dict | None:
        with self.lock:
            for i, job in enumerate(self.queue):
                if job['cam'] not in self.busy:
                    self.busy.add(job['cam'])
                    return self.queue.pop(i)
        return None

    def note(self, clip_id: str, job: dict | None) -> None:
        with self.lock:
            if job is None:
                self.inflight.pop(clip_id, None)
            else:
                self.inflight[clip_id] = job
            vm.save_json(INFLIGHT, self.inflight)

    def cleanup(self, api: vm.Api, clip_id: str) -> None:
        for _ in range(4):
            try:
                api.json('POST', f'/clips/{clip_id}/stop', {})
            except (vm.ApiError, requests.RequestException):
                pass
            try:
                api.json('DELETE', f'/clips/{clip_id}')
                break
            except vm.ApiError as err:
                if err.code == 'NOT_FOUND' or err.status == 404:
                    break                      # already gone (a failed export leaves no file)
                time.sleep(5)
            except requests.RequestException:
                time.sleep(5)
        else:
            vm.log(LOG, f'WARNING: could not delete {clip_id} from the VM; it stays listed in {INFLIGHT.name}')
            return
        self.note(clip_id, None)

    def start_export(self, api: vm.Api, job: dict) -> dict:
        start = datetime.strptime(job['start'], '%Y-%m-%dT%H:%M:%S')
        ask = min(job['secs'] + (CHUNK_PAD_S if job.get('chunk') else PAD_S), MAX_EXPORT_S)
        body = {'camera': int(job['cam'].split(':')[1]), 'start': job['start'],
                'end': (start + timedelta(seconds=ask)).strftime('%Y-%m-%dT%H:%M:%S')}
        for _ in range(BUSY_RETRIES):
            try:
                return api.json('POST', f'/nvrs/{vm.HIK}/exports', body)
            except vm.ApiError as err:
                if err.code != 'BUSY':
                    raise
                time.sleep(15)
        raise vm.ApiError(409, 'BUSY', 'clip jobs stayed busy')

    def run_job(self, api: vm.Api, job: dict) -> dict:
        rec = {'key': job['key'], 'cam': job['cam'], 'start': job['start'], 'secs': job['secs'], 'window': job['window']}
        t0 = time.time()
        clip = self.start_export(api, job)
        clip_id = clip['id']
        self.note(clip_id, job)
        try:
            wall = job['secs'] + (0 if job.get('chunk') else START_SLACK_S)
            while time.time() - t0 < wall:
                time.sleep(min(POLL_S, max(1.0, wall - (time.time() - t0))))
                view = api.json('GET', f'/clips/{clip_id}')
                if view['state'] != 'recording':
                    break
                if self.halt.is_set() and STOP.exists():
                    break                      # a stop request keeps what has been saved so far
            view = api.json('POST', f'/clips/{clip_id}/stop', {})
            if view['state'] != 'done' or view.get('size', 0) < MIN_CLIP_BYTES:
                return {**rec, 'status': 'failed', 'clip_id': clip_id, 'error': view.get('error') or 'too small',
                        'wall_s': round(time.time() - t0)}
            slug = self.cams[job['cam']]['slug']
            folder = VIDEO / job['start'][:10].replace('-', '')
            if job.get('chunk'):
                folder = folder / f"{slug}-chunks"
            dest = folder / f"{slug}-{job['start'][11:].replace(':', '')}.mp4"
            size = api.download(f'/clips/{clip_id}/file', dest)
        finally:
            self.cleanup(api, clip_id)
        secs = media_seconds(dest)
        wall_s = time.time() - t0
        status = 'done' if secs >= MIN_MEDIA_SHARE * min(job['secs'], wall_s) else 'looped'
        return {**rec, 'status': status, 'chunk': bool(job.get('chunk')), 'clip_id': clip_id, 'file': str(dest.relative_to(OUT)).replace('\\', '/'),
                'size': size, 'media_s': round(secs, 1), 'wall_s': round(time.time() - t0)}

    def after(self, api: vm.Api, rec: dict) -> None:
        vm.append_jsonl(DONE, {**rec, 't': datetime.now().isoformat(timespec='seconds')})
        vm.log(LOG, f"{rec['cam']} {rec['start']}{' chunk' if rec.get('chunk') else ''} {rec['status']} {rec.get('size', 0) // (1 << 20)}MB "
                    f"media {rec.get('media_s', 0)}s wall {rec.get('wall_s', 0)}s {rec.get('error', '')}")
        with self.lock:
            self.fails = self.fails + 1 if rec['status'] in ('failed', 'looped') else 0
            fails = self.fails
        health = api.health(vm.HIK)
        if health != 'online':
            self.stop(f'recorder health is {health}')
        elif fails >= FAILS_BEFORE_STOP:
            self.stop(f'{fails} failures in a row')
        else:
            self.check_disk()

    def check_disk(self) -> None:
        try:
            free = vm.vm_free_bytes()
        except Exception as err:  # noqa: BLE001 - a failed check must not stop the run
            vm.log(LOG, 'VM disk check failed:', err)
            return
        if free < MIN_VM_FREE:
            self.stop(f'VM disk {free / 1024 ** 3:.1f} GB free')

    def worker(self, port: int) -> None:
        with vm.Api(port) as api:
            while not self.should_stop():
                job = self.take()
                if job is None:
                    if not self.queue:
                        return
                    time.sleep(2)
                    continue
                try:
                    rec = self.run_job(api, job)
                except Exception as err:  # noqa: BLE001 - logged, counted as a failure
                    rec = {'key': job['key'], 'cam': job['cam'], 'start': job['start'], 'secs': job['secs'],
                           'window': job['window'], 'status': 'failed', 'error': f'{type(err).__name__}: {err}'}
                finally:
                    with self.lock:
                        self.busy.discard(job['cam'])
                self.after(api, rec)


def make_jobs(day: str, windows: list[str], cams: list[str], chunk_cams: set[str] = frozenset(),
              chunk_s: int = 30, chunk_step: int = 26) -> list[dict]:
    jobs = []
    for wi, w in enumerate(windows):
        a, b = w.split('-')
        start = datetime.strptime(f'{day}T{a}', '%Y-%m-%dT%H:%M')
        secs = int((datetime.strptime(f'{day}T{b}', '%Y-%m-%dT%H:%M') - start).total_seconds())
        if not 60 <= secs <= MAX_EXPORT_S - 60:
            raise SystemExit(f'window {w}: length must be 1-29 min')
        for c in cams:
            key = f'{vm.HIK}:{c}'
            if c in chunk_cams:
                for k in range(0, secs, chunk_step):
                    at = start + timedelta(seconds=k)
                    jobs.append({'key': f"{key}|{at.isoformat()}|c", 'cam': key, 'start': at.strftime('%Y-%m-%dT%H:%M:%S'),
                                 'secs': chunk_s, 'window': wi, 'chunk': True})
                continue
            jobs.append({'key': f"{key}|{start.isoformat()}", 'cam': key, 'start': start.strftime('%Y-%m-%dT%H:%M:%S'),
                         'secs': secs, 'window': wi})
    return jobs


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--day', default='2026-12-21')
    ap.add_argument('--windows', default='')
    ap.add_argument('--cams', default='')
    ap.add_argument('--workers', type=int, default=WORKERS)
    ap.add_argument('--stop', action='store_true')
    ap.add_argument('--retry-failed', action='store_true')
    ap.add_argument('--chunk-cams', default='', help='cameras saved as short overlapping pieces (playback loops otherwise)')
    ap.add_argument('--chunk-s', type=int, default=30)
    ap.add_argument('--chunk-step', type=int, default=26)
    args = ap.parse_args()
    STATE.mkdir(parents=True, exist_ok=True)
    if args.stop:
        STOP.write_text('stop', encoding='utf-8')
        print('Asked the downloader to stop; exports in flight are stopped, saved and deleted from the VM.')
        return
    if collector_running():
        raise SystemExit('The footage collector (playback_collect.py) is still running; not starting.')
    if PID.exists() and pid_alive(int(PID.read_text().strip() or 0)):
        raise SystemExit('Another downloader is running.')
    STOP.unlink(missing_ok=True)
    PID.write_text(str(os.getpid()), encoding='utf-8')
    cams = vm.load_json(vm.OUT / 'cameras.json')
    finished = {r['key']: r['status'] for r in vm.read_jsonl(DONE)}
    skip = {'done'} if args.retry_failed else {'done', 'failed'}
    jobs = [j for j in make_jobs(args.day, [w for w in args.windows.split(',') if w], [c for c in args.cams.split(',') if c],
                                 {c for c in args.chunk_cams.split(',') if c}, args.chunk_s, args.chunk_step)
            if finished.get(j['key']) not in skip]
    jobs.sort(key=lambda j: (j['window'], 0 if j.get('chunk') else 1))
    runner = Runner(cams, jobs)
    try:
        with vm.Api(TUNNEL_PORTS[0]) as api:
            for clip_id in list(runner.inflight):
                vm.log(LOG, 'removing leftover export', clip_id)
                runner.cleanup(api, clip_id)
            health = api.health(vm.HIK)
            if health != 'online':
                raise SystemExit(f'Hikvision recorder is {health}; not starting.')
        runner.check_disk()
        if runner.halt.is_set():
            raise SystemExit(runner.reason)
        vm.log(LOG, f'start: {len(jobs)} exports, {args.workers} at once')
        threads = [threading.Thread(target=runner.worker, args=(TUNNEL_PORTS[i],), daemon=True)
                   for i in range(min(args.workers, WORKERS))]
        for t in threads:
            t.start()
            time.sleep(20)                     # one playback at a time to start with
        while any(t.is_alive() for t in threads):
            time.sleep(2)
        vm.log(LOG, 'end' + (f' (stopped: {runner.reason})' if runner.reason else ''))
    finally:
        PID.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
