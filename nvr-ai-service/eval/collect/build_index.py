"""Index every collected frame, drop near-duplicates, and write frames.json in sample_frames.py's layout.

Reads state/playback-done.jsonl (Hikvision recordings); state/live-done.jsonl (CP Plus stills) only
with --include-cpplus, because the user says the CP Plus cameras are a fixed dummy set-up.
and writes nvr-lab-testset/collect/frames/frames.json (distinct frames only) plus dups.json.
Duplicate files stay on disk; only the index leaves them out. Safe to re-run at any time.

Near-duplicate test, per camera, against every frame already kept for that camera:
grey 160x90 thumbnail, lightly blurred, the top OSD band (date and time) masked, the difference's
median removed (auto-exposure drift), then the share of pixels that still differ by more than
PIX_DIFF. Below MIN_CHANGED it is a duplicate of the closest kept frame.

Split as in sample_frames.py: each camera's last TEST_SHARE of time is the test block; training
frames within GUARD_S before it are 'guard' (evaluated, never trained on).

Usage: ..\\.venv\\Scripts\\python.exe build_index.py [--min-changed 0.004]
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict

import numpy as np
from PIL import Image, ImageFilter

import vm

THUMB = (160, 90)
OSD_ROWS = 10                     # top rows of the thumbnail ignored (date/time overlay)
PIX_DIFF = 18
MIN_CHANGED = 0.004
TEST_SHARE = 0.30
GUARD_S = 20.0


def thumb(name: str) -> np.ndarray | None:
    try:
        with Image.open(vm.FRAMES / f'{name}.jpg') as img:
            small = img.convert('L').resize(THUMB, Image.BILINEAR).filter(ImageFilter.GaussianBlur(1))
    except OSError:
        return None
    return np.asarray(small, dtype=np.int16)[OSD_ROWS:].reshape(-1)


def records(include_cpplus: bool = False) -> list[dict]:
    out = []
    for rec in vm.read_jsonl(vm.STATE / 'playback-done.jsonl'):
        for f in rec.get('frames', []):
            out.append({'name': f['name'], 'camera': rec['cam'], 'at': f['at'], 'decoded_at': f['at'],
                        'file': rec['file'], 'clip_offset': f['offset'], 'source': 'hik-playback',
                        'width': f.get('width'), 'height': f.get('height')})
    # CP Plus stills are left out by default: the user says those cameras are a fixed dummy set-up.
    for rec in (vm.read_jsonl(vm.STATE / 'live-done.jsonl') if include_cpplus else []):
        out.append({'name': rec['name'], 'camera': rec['cam'], 'at': rec['at'], 'decoded_at': rec['at'],
                    'file': 'snapshot', 'clip_offset': None, 'source': 'cpplus-live',
                    'width': rec.get('width'), 'height': rec.get('height')})
    seen, unique = set(), []
    for r in sorted(out, key=lambda r: (r['camera'], r['at'])):
        if r['name'] not in seen:
            seen.add(r['name'])
            unique.append(r)
    return unique


def dedupe(frames: list[dict], min_changed: float) -> tuple[list[dict], list[dict]]:
    by_cam: dict[str, list[dict]] = defaultdict(list)
    for f in frames:
        by_cam[f['camera']].append(f)
    keep, dups = [], []
    for cam, mine in by_cam.items():
        kept_vecs: list[np.ndarray] = []
        kept: list[dict] = []
        for f in mine:
            vec = thumb(f['name'])
            if vec is None:
                dups.append({**f, 'dup_of': None, 'changed': None, 'reason': 'unreadable'})
                continue
            if kept_vecs:
                diff = np.stack(kept_vecs) - vec
                diff -= np.median(diff, axis=1, keepdims=True).astype(np.int16)
                changed = (np.abs(diff) > PIX_DIFF).mean(axis=1)
                best = int(changed.argmin())
                if changed[best] < min_changed:
                    dups.append({**f, 'dup_of': kept[best]['name'], 'changed': round(float(changed[best]), 5)})
                    continue
            kept_vecs.append(vec)
            kept.append(f)
        keep.extend(kept)
    return keep, dups


def assign_split(frames: list[dict]) -> None:
    by_cam: dict[str, list[dict]] = defaultdict(list)
    for f in frames:
        by_cam[f['camera']].append(f)
    for mine in by_cam.values():
        mine.sort(key=lambda f: f['at'])
        cut = mine[int(len(mine) * (1 - TEST_SHARE))]['at']
        for f in mine:
            f['split'] = 'test' if f['at'] >= cut else ('guard' if f['at'] >= cut - GUARD_S * 1000 else 'train')
            f['test_from'] = cut


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--min-changed', type=float, default=MIN_CHANGED)
    ap.add_argument('--include-cpplus', action='store_true', help='also index the CP Plus stills (off: dummy set-up)')
    args = ap.parse_args()
    frames = records(args.include_cpplus)
    keep, dups = dedupe(frames, args.min_changed)
    assign_split(keep)
    cams = vm.load_json(vm.OUT / 'cameras.json')
    for f in keep:
        f.update(people_hint=None, kind=None)
    vm.save_json(vm.FRAMES / 'frames.json', {
        'version': 1,
        'note': 'Collected by nvr-ai-service/eval/collect (Hikvision recordings via app exports; CP Plus live stills). '
                'Times are ms since epoch. Near-duplicates are left out (see dups.json). No people hints.',
        'cameras': cams, 'frames': keep})
    vm.save_json(vm.OUT / 'dups.json', {'min_changed': args.min_changed, 'dups': dups})
    per_cam = Counter(f['camera'] for f in keep)
    print(f'{len(frames)} frames, {len(keep)} distinct, {len(dups)} near-duplicates')
    for cam, n in sorted(per_cam.items(), key=lambda kv: (kv[0].split(':')[0], int(kv[0].split(':')[1]))):
        print(f"  {cam:12} {cams.get(cam, {}).get('slug', '?'):28} {n}")
    print('split:', Counter(f['split'] for f in keep))


if __name__ == '__main__':
    main()
