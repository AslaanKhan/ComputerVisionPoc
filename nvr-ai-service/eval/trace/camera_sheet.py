"""Contact sheet of camera views from the collected frames (one frame per camera, nearest a time).

Writes to nvr-lab-testset/trace-sim/sheets/ (pictures of people stay on this PC, never committed).

  ..\\.venv\\Scripts\\python.exe camera_sheet.py --day 20261221 --near 1200 [--cams service-area,office-entry]
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[3]
COLLECT = ROOT / 'nvr-lab-testset' / 'collect'
OUT = ROOT / 'nvr-lab-testset' / 'trace-sim' / 'sheets'
NAME_RE = re.compile(r'^(?P<slug>.+)-(?P<day>\d{8})-(?P<hh>\d{2})(?P<mm>\d{2})(?P<ss>\d{2})-\d{3}$')
TILE = (800, 450)
COLS = 2
PER_SHEET = 10


def frames_by_cam(day: str) -> dict[str, list[tuple[int, Path]]]:
    out: dict[str, list[tuple[int, Path]]] = {}
    for p in sorted((COLLECT / 'frames').glob(f'*-{day}-*.jpg')):
        m = NAME_RE.match(p.stem)
        if not m:
            continue
        minutes = int(m['hh']) * 60 + int(m['mm'])
        out.setdefault(m['slug'], []).append((minutes, p))
    return out


def tile(path: Path, label: str) -> Image.Image:
    img = Image.open(path).convert('RGB').resize(TILE)
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype('arial.ttf', 26)
    except OSError:
        font = ImageFont.load_default()
    draw.rectangle((0, 0, TILE[0], 36), fill=(0, 0, 0))
    draw.text((8, 4), label, fill=(255, 255, 0), font=font)
    return img


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--day', default='20261221')
    ap.add_argument('--near', default='1200', help='HHMM')
    ap.add_argument('--cams', default='', help='comma-separated slugs (default: all Hikvision)')
    ap.add_argument('--all-times', action='store_true', help='every distinct time of the given cameras')
    ap.add_argument('--name', default='cams')
    args = ap.parse_args()
    cams = json.loads((COLLECT / 'cameras.json').read_text(encoding='utf-8'))
    num = {v['slug']: k.split(':')[1] for k, v in cams.items() if k.startswith('69ad3db5:')}
    want = [s for s in args.cams.split(',') if s] or sorted(num, key=lambda s: int(num[s]))
    target = int(args.near[:2]) * 60 + int(args.near[2:])
    found = frames_by_cam(args.day)
    picks = []
    for slug in want:
        rows = found.get(slug, [])
        if not rows:
            continue
        if args.all_times:
            seen = set()
            for minutes, p in rows:
                if minutes // 10 not in seen:
                    seen.add(minutes // 10)
                    picks.append((f'{num.get(slug, "?")} {slug} {minutes // 60:02d}:{minutes % 60:02d}', p))
        else:
            minutes, p = min(rows, key=lambda r: abs(r[0] - target))
            picks.append((f'{num.get(slug, "?")} {slug} {minutes // 60:02d}:{minutes % 60:02d}', p))
    OUT.mkdir(parents=True, exist_ok=True)
    for start in range(0, len(picks), PER_SHEET):
        part = picks[start:start + PER_SHEET]
        rows = (len(part) + COLS - 1) // COLS
        sheet = Image.new('RGB', (TILE[0] * COLS, TILE[1] * rows))
        for i, (label, p) in enumerate(part):
            sheet.paste(tile(p, label), ((i % COLS) * TILE[0], (i // COLS) * TILE[1]))
        dest = OUT / f'{args.name}-{args.day}-{args.near}-{start // PER_SHEET}.jpg'
        sheet.save(dest, quality=85)
        print(dest)


if __name__ == '__main__':
    main()
