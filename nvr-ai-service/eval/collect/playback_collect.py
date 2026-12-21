"""Hikvision (ISUP) recordings -> short MP4 clips and a few frames each, spread over days and hours.

Read-only towards the recorder: it only uses what the app's own "save recording" button does
(POST /nvrs/<id>/exports), stops each export after WALL_S seconds (POST /clips/<id>/stop), downloads
the MP4, deletes it from the VM (DELETE /clips/<id>), and keeps a few frames from it.

Why stop early: an export of exactly N seconds makes go2rtc re-open the finished playback and the
MP4 repeats itself; asking for a longer window and stopping after WALL_S gives one clean session.

Plan: every online camera x every day with recordings x BLOCKS equal parts of the day, one random
moment in each part. Jobs are done in passes so an early stop still covers all cameras and hours:
pass 0/1 = the last RECENT_DAYS days (alternate halves of the blocks), pass 2/3 = older days.

Resumable (state/playback-done.jsonl), at most WORKERS playbacks at once (each on another camera),
and stops on its own when the recorder looks unwell or the VM disk gets low.

  run:    ..\\.venv\\Scripts\\python.exe playback_collect.py [--first-day 2026-12-09] [--last-day 2026-12-21]
  stop:   ..\\.venv\\Scripts\\python.exe playback_collect.py --stop      (finishes the clips in flight, then exits)
"""
from __future__ import annotations

import argparse
import random
import threading
import time
from datetime import date, datetime, timedelta
from pathlib import Path

import requests

import clipframes
import vm

WORKERS = 2                       # playbacks at once (office upload ~1 Mbit/s per full stream)
WALL_S = 10                       # seconds of real time each export runs (playback is real time)
WINDOW_S = 120                    # window asked of the recorder; stopped long before its end
OFFSETS = (0.5, 3.5, 6.5)         # frames taken, seconds after the clip's first keyframe
BLOCKS = 8                        # parts of the day (3 h each)
RECENT_DAYS = 8
FIRST_DAY = '2026-12-09'          # the recorder keeps from 2026-12-08 ~19:40-22:50 (first full day: 9th)
TUNNEL_PORTS = (18788, 18789)
MIN_VM_FREE = 5 * 1024 ** 3
DISK_EVERY = 50                   # jobs between VM disk checks
FAILS_BEFORE_CHECK = 4            # consecutive failures before a health check and a pause
FAILS_BEFORE_STOP = 8
BUSY_RETRIES = 30
MIN_CLIP_BYTES = 50_000
SEED = 21

DONE = vm.STATE / 'playback-done.jsonl'
INFLIGHT = vm.STATE / 'playback-inflight.json'
PLAN = vm.STATE / 'playback-plan.json'
LOG = vm.STATE / 'playback.log'
STOP = vm.STATE / 'STOP-playback'
PID = vm.STATE / 'playback.pid'
CAMS = vm.OUT / 'cameras.json'


def make_plan(cams: dict, first: date, last: date, now_clock: datetime) -> list[dict]:
    rng = random.Random(SEED)
    keys = sorted(cams, key=lambda k: int(k.split(':')[1]))
    jobs = []
    block_s = 24 * 3600 // BLOCKS
    n_days = (last - first).days + 1
    for di in range(n_days):
        day = first + timedelta(days=di)
        recent = (last - day).days < RECENT_DAYS
        for ci, cam in enumerate(keys):
            for b in range(BLOCKS):
                offset = b * block_s + rng.randrange(0, block_s - WINDOW_S - 60)
                start = datetime.combine(day, datetime.min.time()) + timedelta(seconds=offset)
                if start + timedelta(seconds=WINDOW_S) > now_clock:
                    continue
                half = (b + di + ci) % 2
                jobs.append({'cam': cam, 'start': start.strftime('%Y-%m-%dT%H:%M:%S'),
                             'pass': (0 if recent else 2) + half, 'r': rng.random()})
    jobs.sort(key=lambda j: (j['pass'], j['r']))
    return jobs


class Runner:
    def __init__(self, cams: dict, jobs: list[dict]):
        self.cams = cams
        self.queue = jobs
        self.lock = threading.Lock()
        self.busy_cams: set[str] = set()
        self.inflight: dict[str, dict] = {}
        self.fails = 0
        self.count = 0
        self.halt = threading.Event()
        self.reason = ''

    # ---- shared state -------------------------------------------------------------------
    def take(self) -> dict | None:
        with self.lock:
            for i, job in enumerate(self.queue):
                if job['cam'] not in self.busy_cams:
                    self.busy_cams.add(job['cam'])
                    return self.queue.pop(i)
            return None

    def release(self, job: dict) -> None:
        with self.lock:
            self.busy_cams.discard(job['cam'])

    def note_inflight(self, clip_id: str, job: dict | None) -> None:
        with self.lock:
            if job is None:
                self.inflight.pop(clip_id, None)
            else:
                self.inflight[clip_id] = job
            vm.save_json(INFLIGHT, self.inflight)

    def stop(self, reason: str) -> None:
        if not self.halt.is_set():
            self.reason = reason
            vm.log(LOG, 'STOPPING:', reason)
        self.halt.set()

    def should_stop(self) -> bool:
        if vm.stop_requested(STOP) and not self.halt.is_set():
            self.stop('stop file found')
        return self.halt.is_set()

    # ---- one job ------------------------------------------------------------------------
    def export(self, api: vm.Api, job: dict) -> dict:
        cam_no = int(job['cam'].split(':')[1])
        start = datetime.strptime(job['start'], '%Y-%m-%dT%H:%M:%S')
        body = {'camera': cam_no, 'start': job['start'],
                'end': (start + timedelta(seconds=WINDOW_S)).strftime('%Y-%m-%dT%H:%M:%S')}
        for _ in range(BUSY_RETRIES):
            try:
                return api.json('POST', f'/nvrs/{vm.HIK}/exports', body)
            except vm.ApiError as err:
                if err.code != 'BUSY':
                    raise
                time.sleep(10)
        raise vm.ApiError(409, 'BUSY', 'clip jobs stayed busy')

    def run_job(self, api: vm.Api, job: dict) -> dict:
        t0 = time.time()
        rec = {'key': f"{job['cam']}|{job['start']}", 'cam': job['cam'], 'start': job['start'], 'pass': job['pass']}
        try:
            clip = self.export(api, job)
        except vm.ApiError as err:
            return {**rec, 'status': 'failed', 'error': str(err), 'wall_s': round(time.time() - t0, 1)}
        clip_id = clip['id']
        self.note_inflight(clip_id, job)
        try:
            time.sleep(max(0.0, WALL_S - (time.time() - t0)))
            view = api.json('POST', f'/clips/{clip_id}/stop', {})
            if view['state'] != 'done' or view.get('size', 0) < MIN_CLIP_BYTES:
                return {**rec, 'status': 'failed', 'clip_id': clip_id, 'error': view.get('error') or 'too small',
                        'wall_s': round(time.time() - t0, 1)}
            slug = self.cams[job['cam']]['slug']
            day = job['start'][:10].replace('-', '')
            start_ms = vm.clock_to_epoch_ms(datetime.strptime(job['start'], '%Y-%m-%dT%H:%M:%S'))
            dest = vm.CLIPS / day / f'{slug}-{vm.stamp_of(start_ms)}.mp4'
            size = api.download(f'/clips/{clip_id}/file', dest)
        finally:
            self.cleanup(api, clip_id)
        frames = []
        for rel, img in clipframes.grab(dest, OFFSETS):
            at = start_ms + int(rel * 1000)
            name = f'{slug}-{vm.stamp_of(at)}'
            clipframes.save(img, vm.FRAMES / f'{name}.jpg')
            frames.append({'name': name, 'at': at, 'offset': rel, 'width': img.width, 'height': img.height})
        return {**rec, 'status': 'done' if frames else 'noframes', 'clip_id': clip_id,
                'file': str(dest.relative_to(vm.OUT)).replace('\\', '/'), 'size': size, 'frames': frames,
                'wall_s': round(time.time() - t0, 1)}

    def cleanup(self, api: vm.Api, clip_id: str) -> None:
        """Make sure the export has ended and its file is gone from the VM."""
        for _ in range(3):
            try:
                api.json('POST', f'/clips/{clip_id}/stop', {})
            except (vm.ApiError, requests.RequestException):
                pass
            try:
                api.json('DELETE', f'/clips/{clip_id}')
                break
            except vm.ApiError as err:
                if err.code == 'NOT_FOUND':
                    break                                 # failed exports leave no file
                time.sleep(3)
            except requests.RequestException:
                time.sleep(3)
        self.note_inflight(clip_id, None)

    # ---- bookkeeping --------------------------------------------------------------------
    def after(self, api: vm.Api, rec: dict) -> None:
        vm.append_jsonl(DONE, {**rec, 't': datetime.now().isoformat(timespec='seconds')})
        with self.lock:
            self.count += 1
            count = self.count
            self.fails = self.fails + 1 if rec['status'] == 'failed' else 0
            fails = self.fails
        vm.log(LOG, f"#{count} {rec['cam']} {rec['start']} {rec['status']} "
                    f"{len(rec.get('frames', []))}f {rec.get('size', 0) // 1024}KB {rec['wall_s']}s "
                    + (rec.get('error', '') if rec['status'] != 'done' else ''))
        if fails >= FAILS_BEFORE_STOP:
            self.stop(f'{fails} failures in a row')
        elif fails and fails % FAILS_BEFORE_CHECK == 0:
            health = api.health(vm.HIK)
            vm.log(LOG, f'{fails} failures in a row; recorder health: {health}')
            if health != 'online':
                self.stop(f'recorder health is {health}')
            else:
                time.sleep(120)
        if count % DISK_EVERY == 0:
            self.check_disk()

    def check_disk(self) -> None:
        try:
            free = vm.vm_free_bytes()
        except Exception as err:                          # noqa: BLE001 - a failed check must not stop the run
            vm.log(LOG, 'VM disk check failed:', err)
            return
        vm.log(LOG, f'VM free disk {free / 1024 ** 3:.1f} GB')
        if free < MIN_VM_FREE:
            self.stop('VM disk below 5 GB free')

    def worker(self, port: int) -> None:
        with vm.Api(port) as api:
            while not self.should_stop():
                job = self.take()
                if job is None:
                    if not self.queue:
                        return
                    time.sleep(1)
                    continue
                try:
                    rec = self.run_job(api, job)
                except Exception as err:                  # noqa: BLE001 - logged, counted as a failure
                    rec = {'key': f"{job['cam']}|{job['start']}", 'cam': job['cam'], 'start': job['start'],
                           'pass': job['pass'], 'status': 'failed', 'error': f'{type(err).__name__}: {err}', 'wall_s': 0}
                finally:
                    self.release(job)
                self.after(api, rec)


def clean_leftovers() -> None:
    """Exports a previous run left on the VM (it was killed mid-clip): stop and delete them."""
    left = vm.load_json(INFLIGHT) if INFLIGHT.exists() else {}
    if not left:
        return
    with vm.Api(TUNNEL_PORTS[0]) as api:
        runner = Runner({}, [])
        runner.inflight = dict(left)
        for clip_id in list(left):
            vm.log(LOG, 'removing leftover export', clip_id)
            runner.cleanup(api, clip_id)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--first-day', default=FIRST_DAY)
    ap.add_argument('--last-day', default=None, help='default: today')
    ap.add_argument('--max-pass', type=int, default=3)
    ap.add_argument('--replan', action='store_true', help='make a new plan (keeps what is done)')
    ap.add_argument('--retry-failed', action='store_true')
    ap.add_argument('--limit', type=int, default=0, help='do at most this many jobs (a trial)')
    ap.add_argument('--stop', action='store_true', help='ask a running collector to stop')
    args = ap.parse_args()
    if args.stop:
        STOP.parent.mkdir(parents=True, exist_ok=True)
        STOP.write_text('stop', encoding='utf-8')
        print('Asked the playback collector to stop; it finishes the clips in flight first.')
        return
    STOP.unlink(missing_ok=True)
    vm.write_pid(PID)
    clean_leftovers()
    with vm.Api(TUNNEL_PORTS[0]) as api:
        health = api.health(vm.HIK)
        if health != 'online':
            raise SystemExit(f'Hikvision recorder is {health}; not starting.')
        if args.replan or not PLAN.exists():
            cams = {k: v for k, v in vm.camera_map(api, vm.HIK).items() if v['online']}
            known = vm.load_json(CAMS) if CAMS.exists() else {}
            vm.save_json(CAMS, {**known, **cams})
            now_clock = datetime.now(vm.IST).replace(tzinfo=None) - timedelta(minutes=15)
            last = date.fromisoformat(args.last_day) if args.last_day else now_clock.date()
            plan = make_plan(cams, date.fromisoformat(args.first_day), last, now_clock)
            vm.save_json(PLAN, {'made': datetime.now().isoformat(timespec='seconds'), 'cams': sorted(cams), 'jobs': plan})
    plan = vm.load_json(PLAN)
    cams = vm.load_json(CAMS)
    finished = {r['key']: r['status'] for r in vm.read_jsonl(DONE)}
    skip = {'done', 'noframes'} if args.retry_failed else {'done', 'noframes', 'failed'}
    jobs = [j for j in plan['jobs'] if j['pass'] <= args.max_pass
            and finished.get(f"{j['cam']}|{j['start']}") not in skip]
    if args.limit:
        jobs = jobs[:args.limit]
    vm.log(LOG, f'start: {len(jobs)} jobs to do ({len(plan["jobs"])} planned, {len(finished)} recorded), '
                f'{WORKERS} at once, {WALL_S}s each')
    runner = Runner(cams, jobs)
    runner.check_disk()
    threads = [threading.Thread(target=runner.worker, args=(TUNNEL_PORTS[i],), daemon=True) for i in range(WORKERS)]
    for i, t in enumerate(threads):
        t.start()
        time.sleep(3 if i == 0 else 0)                    # gentle start: one playback, then the second
    try:
        while any(t.is_alive() for t in threads):
            time.sleep(1)
    except KeyboardInterrupt:
        runner.stop('Ctrl+C')
        for t in threads:
            t.join(WALL_S * 4)
    runner.check_disk()
    vm.log(LOG, f'end: {runner.count} jobs this run' + (f' (stopped: {runner.reason})' if runner.reason else ''))
    PID.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
