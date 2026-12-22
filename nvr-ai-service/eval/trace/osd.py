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
CHANGE_LEVEL = 8.0          # mean absolute grey change in the digit box that counts as a tick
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


def phase(tk: list[float]) -> float:
    """Fraction of a second (0..1) at which the clock ticks, as a circular mean of the tick times."""
    ang = np.array(tk) % 1.0 * 2 * np.pi
    return float(np.arctan2(np.sin(ang).mean(), np.cos(ang).mean()) / (2 * np.pi) % 1.0)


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
        frac = phase(tk)
        clock0 = shown + 1 - frac          # the digit first changes at rel = frac (a tick may be missed)
        offset = clock0 - datetime.strptime(asked[name], '%Y-%m-%dT%H:%M:%S').timestamp()
        res[name] = {'offset_s': round(offset, 3), 'phase': round(frac, 3), 'ticks': len(tk),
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
    boxes = json.loads((Path(__file__).parent / 'osd_boxes.json').read_text(encoding='utf-8'))
    for name, r in reads.items():
        r.setdefault('box', boxes[Path(name).name.rsplit('-', 1)[0]])
    res = align(reads, asked)
    dest = SIM / 'state' / 'align.json'
    old = json.loads(dest.read_text(encoding='utf-8')) if dest.exists() else {}
    dest.write_text(json.dumps({**old, **res}, indent=1), encoding='utf-8')
    json.dump(res, sys.stdout, indent=1)


if __name__ == '__main__':
    main()


# ---- automatic reading of the seconds (for the many short chunks) ------------------------------------------
PAD = 4


def _frames_grey(path: Path, box: list[int], seconds: float):
    """(rel, grey picture of the box grown by PAD px on each side)."""
    x1, y1, x2, y2 = box[0] - PAD, box[1] - PAD, box[2] + PAD, box[3] + PAD
    with av.open(str(path)) as cont:
        stream = cont.streams.video[0]
        stream.codec_context.thread_type = 'AUTO'
        first = None
        for frame in cont.decode(stream):
            if frame.time is None:
                continue
            if first is None:
                if not frame.key_frame:
                    continue
                first = frame.time
            rel = frame.time - first
            if rel > seconds:
                return
            yield rel, frame.to_ndarray(format='gray')[y1:y2, x1:x2].astype(np.float32)


def _slot(grey: np.ndarray, which: int) -> np.ndarray:
    """The padded picture around the tens (0) or ones (1) digit."""
    w = grey.shape[1] - 2 * PAD
    half = w // 2
    x0 = PAD + (0 if which == 0 else w - half)
    return grey[:, x0 - PAD:x0 + half + PAD]


def build_templates(path: Path, box: list[int], shown_s: int, seconds: float = 25.0) -> dict[int, np.ndarray]:
    """Digit pictures 0-9 of one camera's OSD: the ones digit of a clip whose first shown seconds value is known,
    labelled by counting the clock ticks."""
    frac = phase(ticks(path, box))
    temps: dict[int, list[np.ndarray]] = {}
    for rel, grey in _frames_grey(path, box, seconds):
        if abs((rel - frac) % 1.0 - 0.5) > 0.3:
            continue                                    # stay away from the moments the digit changes
        passed = int(np.floor(rel - frac)) + 1 if rel >= frac else 0
        temps.setdefault((shown_s + passed) % 10, []).append(_slot(grey, 1)[PAD:-PAD, PAD:-PAD])
    return {d: np.mean(v, 0).astype(np.float32) for d, v in temps.items()}


def read_digit(slot: np.ndarray, temps: dict[int, np.ndarray]) -> tuple[int, float]:
    import cv2  # noqa: PLC0415
    best, best_s = -1, -2.0
    for d, t in temps.items():
        if t.shape[0] > slot.shape[0] or t.shape[1] > slot.shape[1]:
            continue
        res = cv2.matchTemplate(slot, t, cv2.TM_CCOEFF_NORMED)
        # the OSD turns black over a bright background (midday): an inverted digit gives the negated score
        sc = float(max(res.max(), -res.min()))
        if sc > best_s:
            best, best_s = d, sc
    return best, best_s


def chunk_offset(path: Path, box: list[int], temps: dict[int, np.ndarray], asked: datetime) -> dict:
    """clock(0) - asked, from the seconds read at frame 0 and the tick phase; whole minutes from the asked time."""
    tk = ticks(path, box)
    if len(tk) < 3:
        return {'error': 'few ticks'}
    frac = phase(tk)
    _, grey = next(_frames_grey(path, box, 0.5))
    (tens, st), (ones, so) = read_digit(_slot(grey, 0), temps), read_digit(_slot(grey, 1), temps)
    s = tens * 10 + ones
    base = asked.timestamp()
    cands = [base + d for d in range(-15, 31) if datetime.fromtimestamp(base + d).second == s]
    if not cands or min(st, so) < 0.6:
        return {'error': f'read {s} ({st:.2f}, {so:.2f})'}
    shown = min(cands, key=lambda c: abs(c - base - 3))
    return {'offset_s': round(shown + 1 - frac - base, 3), 'read_s': s, 'match': round(min(st, so), 2),
            'phase': round(frac, 3), 'ticks': len(tk)}
