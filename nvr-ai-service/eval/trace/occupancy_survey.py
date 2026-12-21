"""People per camera per hour from the collected stills (first still of each clip), on CPU.

Used to choose the busy windows to download. Prints a table; writes no pictures.

  ..\\.venv\\Scripts\\python.exe occupancy_survey.py --days 20261214,20261215,20261216,20261217,20261218,20261221
"""
from __future__ import annotations

import argparse
import collections
import json
import re
from pathlib import Path

import cv2

from det import Detector

ROOT = Path(__file__).resolve().parents[3]
FRAMES = ROOT / 'nvr-lab-testset' / 'collect' / 'frames'
OUT = ROOT / 'nvr-lab-testset' / 'trace-sim' / 'survey.json'
NAME_RE = re.compile(r'^(?P<slug>.+)-(?P<day>\d{8})-(?P<hh>\d{2})(?P<mm>\d{2})(?P<ss>\d{2})-\d{3}$')


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--days', required=True)
    args = ap.parse_args()
    det = Detector(640, device='cpu')
    seen = set()
    rows = []
    for day in args.days.split(','):
        for p in sorted(FRAMES.glob(f'*-{day}-*.jpg')):
            m = NAME_RE.match(p.stem)
            if not m or m['slug'].startswith('cp-director') or m['slug'].startswith('cp-meeting'):
                continue
            key = (m['slug'], day, m['hh'] + m['mm'])
            if key in seen:
                continue
            seen.add(key)
            img = cv2.cvtColor(cv2.imread(str(p)), cv2.COLOR_BGR2RGB)
            n = len(det([img], min_score=0.5)[0])
            rows.append({'slug': m['slug'], 'day': day, 'hour': int(m['hh']), 'min': int(m['mm']), 'people': n})
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(rows), encoding='utf-8')
    table = collections.defaultdict(list)
    for r in rows:
        table[(r['slug'], r['hour'])].append(r['people'])
    slugs = sorted({r['slug'] for r in rows})
    print('slug'.ljust(28) + ''.join(f'{h:>4}' for h in range(7, 23)))
    for s in slugs:
        cells = []
        for h in range(7, 23):
            v = table.get((s, h))
            cells.append(f'{sum(v) / len(v):4.1f}' if v else '   .')
        print(s.ljust(28) + ''.join(cells))
    print('\nby day, all cameras summed, per hour:')
    for day in args.days.split(','):
        hours = collections.defaultdict(list)
        for r in rows:
            if r['day'] == day:
                hours[r['hour']].append(r['people'])
        print(day, ' '.join(f'{h}:{sum(v)}/{len(v)}' for h, v in sorted(hours.items()) if 7 <= h <= 22))


if __name__ == '__main__':
    main()
