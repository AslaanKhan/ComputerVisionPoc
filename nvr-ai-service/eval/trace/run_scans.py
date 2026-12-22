"""Scan every downloaded MP4 (scan.py, models loaded once), with OSD alignment when it is known.

  python run_scans.py [--level full] [--fps 5] [--only service-area]
Writes trace-sim/tracks/<stem>-<level>.pkl and appends timings to trace-sim/state/scan-summary.jsonl.
"""
from __future__ import annotations

import argparse
import json
import pickle
import time
from datetime import datetime
from pathlib import Path

import psutil_free
import cues
from det import make_detector
from reid import BodyReID
from scan import SIM, clock_seconds, scan

DONE = SIM / 'state' / 'download-done.jsonl'
SUMMARY = SIM / 'state' / 'scan-summary.jsonl'
ALIGN = SIM / 'state' / 'align.json'
MIN_FREE_RAM_GB = 2.0


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--level', default='full')
    ap.add_argument('--fps', type=float, default=5.0)
    ap.add_argument('--only', default='')
    ap.add_argument('--redo', action='store_true')
    ap.add_argument('--allow-unaligned', action='store_true')
    args = ap.parse_args()
    detector = make_detector('torch')
    reid = BodyReID() if args.level != 'detect' else None
    faces = cues.Faces() if args.level == 'full' else None
    align = json.loads(ALIGN.read_text()) if ALIGN.exists() else {}
    align = {k: v for k, v in align.items() if 'offset_s' in v or 'error' in v}
    last = {}
    for x in DONE.read_text().splitlines():
        if x.strip():
            r = json.loads(x)
            last[r['key']] = r
    for r in last.values():
        if r.get('status') != 'done':
            continue
        path = SIM / r['file']
        if args.only and args.only not in path.name:
            continue
        dest = SIM / 'tracks' / f'{path.stem}-{args.level}.pkl'
        if dest.exists() and not args.redo:
            continue
        if psutil_free.free_gb() < MIN_FREE_RAM_GB:
            raise SystemExit(f'free RAM under {MIN_FREE_RAM_GB} GB; stopping')
        key = Path(r['file']).relative_to('video').as_posix()
        if key not in align and not args.allow_unaligned:
            continue                            # wait for align_auto.py
        offset = align.get(key, {}).get('offset_s')
        if offset is None:                      # unread OSD (e.g. someone in front of it): typical chunk offset
            offset = 1.0 if 'chunks' in key else 0.0
        cam = int(r['cam'].split(':')[1])
        t0 = time.perf_counter()
        res = scan(path, cam, clock_seconds(r['start']) + offset, detector, args.level, args.fps, reid, faces)
        res['wall_s'] = time.perf_counter() - t0
        res['aligned'] = 'offset_s' in align.get(key, {})
        res['window'] = r['window']
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(pickle.dumps(res))
        line = {'file': path.name, 'cam': cam, 'level': args.level, 'fps': args.fps, 'media_s': round(res['media_s'], 1),
                'wall_s': round(res['wall_s'], 1), 'ff': round(res['media_s'] / res['wall_s'], 2), 'frames': res['frames'],
                'tracks': len(res['tracks']), 'objects': len(res['objects']),
                'timing': {k: round(v, 1) for k, v in res['timing'].items()}, 't': datetime.now().isoformat(timespec='seconds')}
        with SUMMARY.open('a', encoding='utf-8') as fh:
            fh.write(json.dumps(line) + '\n')
        print(json.dumps(line), flush=True)


if __name__ == '__main__':
    main()
