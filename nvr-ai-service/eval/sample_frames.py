"""Step 1: sample an evaluation set from the lab's saved 1080p recordings (no camera or recorder contact).

Weighted toward moments with people (the findings DB's sightings), with crowded and empty moments kept,
at least MIN_GAP_S apart on one camera. Frames go to nvr-lab-testset/eval/frames/ as JPEG with frames.json.
Split for the pilot fine-tune by time: each camera's last ~30 % of sampled time is the test block, and
training frames within GUARD_S before it are dropped so near-identical neighbours never straddle the split.

Usage: .venv\\Scripts\\python.exe sample_frames.py [--total 440] [--seed 7]
"""
from __future__ import annotations

import argparse
import random
import sqlite3
from collections import Counter
from datetime import datetime, timedelta, timezone

import av
from PIL import Image

from common import CAMERAS, FINDINGS, FRAMES, SLUG, save_json

MIN_GAP_S = 3.0
GUARD_S = 20.0
TEST_SHARE = 0.30
WEIGHT = {'empty': 1.0, 'some': 3.0, 'crowd': 8.0}
IST = timezone(timedelta(hours=5, minutes=30))


def recordings(db) -> list[dict]:
    rows = db.execute('select camera_key, started_at, ended_at, file, width, height, kept, media_ms from recordings '
                      'where ended_at is not null order by camera_key, started_at').fetchall()
    cols = ('camera', 'start', 'end', 'file', 'width', 'height', 'kept', 'media_ms')
    return [dict(zip(cols, r)) for r in rows if r[0] in CAMERAS and r[4] == 1920]


def sightings(db) -> dict[str, list[tuple[int, int]]]:
    out: dict[str, list[tuple[int, int]]] = {}
    for cam, a, b in db.execute("select camera_key, first_at, last_at from sightings where label = 'person'"):
        out.setdefault(cam, []).append((a, b))
    return out


def kind_of(n: int) -> str:
    return 'empty' if n == 0 else ('crowd' if n >= 4 else 'some')


def candidates(recs, seen) -> list[dict]:
    """One candidate per second of recorded video, with the number of people the lab saw then."""
    out = []
    for r in recs:
        spans = seen.get(r['camera'], [])
        t = r['start'] + 500
        while t < r['end'] - 500:
            n = sum(1 for a, b in spans if a - 1000 <= t <= b + 1000)
            out.append({'camera': r['camera'], 'at': t, 'file': r['file'], 'rec_start': r['start'],
                        'stretch': (r['end'] - r['start']) / r['media_ms'] if r['media_ms'] else 1.0,
                        'people_hint': n, 'kind': kind_of(n)})
            t += 1000
    return out


def pick(cands, total, rng) -> list[dict]:
    """Weighted sampling without replacement, MIN_GAP_S apart per camera, about equal per camera."""
    chosen = []
    for cam in CAMERAS:
        pool = [c for c in cands if c['camera'] == cam]
        want = total // len(CAMERAS)
        keys = sorted(pool, key=lambda c: rng.random() ** (1.0 / WEIGHT[c['kind']]), reverse=True)
        taken: list[int] = []
        for c in keys:
            if len(taken) >= want:
                break
            if all(abs(c['at'] - t) >= MIN_GAP_S * 1000 for t in taken):
                taken.append(c['at'])
                chosen.append(c)
    return sorted(chosen, key=lambda c: (c['camera'], c['at']))


def assign_split(frames) -> None:
    for cam in CAMERAS:
        mine = sorted((f for f in frames if f['camera'] == cam), key=lambda f: f['at'])
        if not mine:
            continue
        cut = mine[int(len(mine) * (1 - TEST_SHARE))]['at']
        for f in mine:
            if f['at'] >= cut:
                f['split'] = 'test'
            elif f['at'] >= cut - GUARD_S * 1000:
                f['split'] = 'guard'          # evaluated, never trained on
            else:
                f['split'] = 'train'
        for f in mine:
            f['test_from'] = cut


def name_of(c) -> str:
    stamp = datetime.fromtimestamp(c['at'] / 1000, IST).strftime('%Y%m%d-%H%M%S-%f')[:-3]
    return f"{SLUG[c['camera']]}-{stamp}"


def decode(frames) -> None:
    """Decode each recording once, in order, keeping the first frame at or after each wanted time."""
    by_file: dict[str, list[dict]] = {}
    for f in frames:
        by_file.setdefault(f['file'], []).append(f)
    FRAMES.mkdir(parents=True, exist_ok=True)
    for file, wanted in by_file.items():
        wanted.sort(key=lambda f: f['at'])
        path = FINDINGS / 'video' / file
        with av.open(str(path)) as box:
            stream = box.streams.video[0]
            stream.codec_context.thread_type = 'AUTO'
            first = None
            i = 0
            for frame in box.decode(stream):
                if frame.time is None:
                    continue
                if first is None:
                    first = frame.time
                # Wall time runs longer than media time when the recorder dropped frames: spread media over the span.
                at = wanted[0]['rec_start'] + (frame.time - first) * 1000 * wanted[0]['stretch']
                while i < len(wanted) and at >= wanted[i]['at']:
                    img = frame.to_image()
                    wanted[i]['decoded_at'] = round(at)
                    img.save(FRAMES / f"{wanted[i]['name']}.jpg", quality=92)
                    i += 1
                if i >= len(wanted):
                    break
        missing = [w['name'] for w in wanted if 'decoded_at' not in w]
        print(f'{file}: {len(wanted) - len(missing)} frames' + (f', {len(missing)} past the end' if missing else ''))
        for w in wanted:
            w.setdefault('decoded_at', None)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--total', type=int, default=440)
    ap.add_argument('--seed', type=int, default=7)
    args = ap.parse_args()
    db = sqlite3.connect(f"file:{FINDINGS / 'findings.db'}?mode=ro", uri=True)
    recs = recordings(db)
    cands = candidates(recs, sightings(db))
    print('candidate seconds:', Counter((c['camera'], c['kind']) for c in cands))
    frames = pick(cands, args.total, random.Random(args.seed))
    for f in frames:
        f['name'] = name_of(f)
    decode(frames)
    frames = [f for f in frames if f['decoded_at'] is not None]
    assign_split(frames)
    for f in frames:
        Image.open(FRAMES / f"{f['name']}.jpg").verify()
    print('picked:', Counter((f['camera'], f['kind']) for f in frames))
    print('split:', Counter((f['camera'], f['split']) for f in frames))
    save_json(FRAMES / 'frames.json', {
        'version': 1, 'note': 'Sampled from nvr-lab-findings/video (1080p only). Times are ms since epoch; '
        'people_hint is how many person sightings the lab had then (a weighting hint, not ground truth).',
        'frames': [{k: f[k] for k in ('name', 'camera', 'at', 'decoded_at', 'file', 'people_hint', 'kind', 'split',
                                     'test_from')} for f in frames]})


if __name__ == '__main__':
    main()
