"""Align each downloaded MP4 to the recorder clock using the burned-in OSD clock.

1. `strip`: the OSD band of each file's first keyframe, one row per file, to read the shown time by eye
   (written to nvr-lab-testset/trace-sim/sheets/osd-strip-*.png; rows are labelled with the file name).
2. `phase`: the instants at which the OSD seconds digit changes, from the pixel change in its box
   (the box is given per camera). Then clock(rel) = shown_at_0 + 1 + (rel - first_change).
3. `align`: both together -> trace-sim/state/align.json {file: offset_s} where clock(0) = asked_start + offset.

  python osd.py strip <mp4>...
  python osd.py align --reads reads.json        (reads.json: {file: {"shown": "HH:MM:SS", "box": [x1,y1,x2,y2]}})
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

import av
import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
SIM = ROOT / 'nvr-lab-testset' / 'trace-sim'
BAND = (0, 0, 1100, 130)
CHANGE_LEVEL = 12.0          # mean absolute grey change in the digit box that counts as a tick
SCAN_S = 30.0                # seconds of video looked at for the ticks


def first_keyframe(path: Path) -> Image.Image:
    with av.open(str(path)) as box:
        for frame in box.decode(box.streams.video[0]):
            if frame.key_frame:
                return frame.to_image()
    raise RuntimeError(f'{path}: no keyframe')


def strip(paths: list[Path]) -> Path:
    rows = []
    for p in paths:
        img = first_keyframe(p).crop(BAND)
        canvas = Image.new('RGB', (BAND[2] + 420, BAND[3]), 'black')
        canvas.paste(img, (0, 0))
        ImageDraw.Draw(canvas).text((BAND[2] + 10, 50), p.name, fill='yellow')
        rows.append(canvas)
    out = Image.new('RGB', (rows[0].width, sum(r.height for r in rows)))
    y = 0
    for r in rows:
        out.paste(r, (0, y))
        y += r.height
    dest = SIM / 'sheets' / f'osd-strip-{paths[0].stem}.png'
    out.save(dest)
    return dest


def ticks(path: Path, box: list[int]) -> list[float]:
    """Times (s after the first keyframe) at which the seconds digit changed."""
    x1, y1, x2, y2 = box
    out, prev, first = [], None, None
    with av.open(str(path)) as cont:
        stream = cont.streams.video[0]
        stream.codec_context.thread_type = 'AUTO'
        for frame in cont.decode(stream):
            if frame.time is None:
                continue
            if first is None:
                if not frame.key_frame:
                    continue
                first = frame.time
            rel = frame.time - first
            if rel > SCAN_S:
                break
            grey = frame.to_ndarray(format='gray')[y1:y2, x1:x2].astype(np.float32)
            if prev is not None and np.abs(grey - prev).mean() > CHANGE_LEVEL:
                if not out or rel - out[-1] > 0.5:
                    out.append(rel)
            prev = grey
    return out


def align(reads: dict, asked: dict) -> dict:
    res = {}
    for name, r in reads.items():
        path = SIM / 'video' / name
        tk = ticks(path, r['box'])
        if len(tk) < 3:
            res[name] = {'error': f'only {len(tk)} ticks'}
            continue
        gaps = np.diff(tk)
        day = asked[name][:10]
        shown = datetime.strptime(f"{day}T{r['shown']}", '%Y-%m-%dT%H:%M:%S').timestamp()
        clock0 = shown + 1 - tk[0]
        offset = clock0 - datetime.strptime(asked[name], '%Y-%m-%dT%H:%M:%S').timestamp()
        res[name] = {'offset_s': round(offset, 3), 'first_tick': round(tk[0], 3), 'ticks': len(tk),
                     'tick_gap_mean': round(float(gaps.mean()), 3), 'tick_gap_sd': round(float(gaps.std()), 3)}
    return res


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd', choices=('strip', 'align'))
    ap.add_argument('files', nargs='*', type=Path)
    ap.add_argument('--reads', type=Path)
    args = ap.parse_args()
    if args.cmd == 'strip':
        print(strip(args.files))
        return
    reads = json.loads(args.reads.read_text(encoding='utf-8'))
    done = [json.loads(line) for line in (SIM / 'state' / 'download-done.jsonl').read_text().splitlines() if line.strip()]
    asked = {Path(r['file']).relative_to('video').as_posix(): r['start'] for r in done if r.get('status') == 'done'}
    res = align(reads, asked)
    (SIM / 'state' / 'align.json').write_text(json.dumps(res, indent=1), encoding='utf-8')
    json.dump(res, sys.stdout, indent=1)


if __name__ == '__main__':
    main()
