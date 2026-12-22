"""OSD alignment of every downloaded file: digit templates per camera from one file whose first shown seconds
were read by eye (osd_reads.json: {slug: [relative video path, seconds]}), then automatic reading for the rest.

  python align_auto.py
"""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path

import osd

SIM = osd.SIM
HERE = Path(__file__).parent


def main() -> None:
    boxes = json.loads((HERE / 'osd_boxes.json').read_text())
    reads = json.loads((HERE / 'osd_reads.json').read_text())
    dest = SIM / 'state' / 'align.json'
    done = json.loads(dest.read_text()) if dest.exists() else {}
    temps = {}
    recs = {}
    for line in (SIM / 'state' / 'download-done.jsonl').read_text().splitlines():
        if line.strip():
            r = json.loads(line)
            recs[r['key']] = r
    for r in recs.values():
        if r.get('status') != 'done':
            continue
        key = Path(r['file']).relative_to('video').as_posix()
        if 'offset_s' in done.get(key, {}):
            continue
        slug = Path(key).stem.rsplit('-', 1)[0]
        if slug not in reads:
            continue
        if slug not in temps:
            ref, shown = reads[slug]
            temps[slug] = osd.build_templates(SIM / 'video' / ref, boxes[slug], shown)
        asked = datetime.strptime(r['start'], '%Y-%m-%dT%H:%M:%S')
        done[key] = osd.chunk_offset(SIM / r['file'], boxes[slug], temps[slug], asked)
        print(key, done[key], flush=True)
        dest.write_text(json.dumps(done, indent=1))


if __name__ == '__main__':
    main()
