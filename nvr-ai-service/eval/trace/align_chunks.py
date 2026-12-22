"""OSD alignment of every downloaded chunk of a camera (templates from the first chunk, whose time is read by eye).

  python align_chunks.py --slug service-area --first-shown 3
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime
from pathlib import Path

import osd

SIM = osd.SIM


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--slug', default='service-area')
    ap.add_argument('--first-shown', type=int, required=True, help='seconds value the first chunk shows at frame 0')
    ap.add_argument('--day', default='20261221')
    args = ap.parse_args()
    box = json.loads((Path(__file__).parent / 'osd_boxes.json').read_text())[args.slug]
    folder = SIM / 'video' / args.day / f'{args.slug}-chunks'
    chunks = sorted(folder.glob('*.mp4'))
    temps = osd.build_templates(chunks[0], box, args.first_shown)
    dest = SIM / 'state' / 'align.json'
    old = json.loads(dest.read_text()) if dest.exists() else {}
    for f in chunks:
        key = f'{args.day}/{folder.name}/{f.name}'
        if key in old and 'offset_s' in old[key]:
            continue
        hh = f.stem.split('-')[-1]
        asked = datetime.strptime(f'{args.day}{hh}', '%Y%m%d%H%M%S')
        old[key] = osd.chunk_offset(f, box, temps, asked)
        print(key, old[key], flush=True)
    dest.write_text(json.dumps(old, indent=1))


if __name__ == '__main__':
    main()
