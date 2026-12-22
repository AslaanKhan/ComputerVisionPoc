"""One camera's MP4 -> tracklets with body, clothes and face cues, plus object sightings; with timings.

Levels (to measure the fast-forward factor of each): detect | reid | full (reid + faces).
Pictures (crops, faces) go to nvr-lab-testset/trace-sim/crops/<stem>/; tracklets to .../tracks/<stem>.pkl.

  python scan.py <mp4> --cam 1 --start 2026-12-21T09:45:00 [--offset 0.0] [--fps 5] [--level full]
"""
from __future__ import annotations

import argparse
import pickle
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import av
import cv2
import numpy as np

import cues
from tracker import Tracker

ROOT = Path(__file__).resolve().parents[3]
SIM = ROOT / 'nvr-lab-testset' / 'trace-sim'
KEEP_CROPS = 8             # body crops kept per tracklet
CROP_EVERY_S = 0.6         # at most one body crop candidate per track per this many seconds
FACE_EVERY_S = 0.2          # entrance camera
FACE_EVERY_OTHER_S = 1.0    # other cameras (desk bays hold many seated people)
GOOD_FACES = 5
MIN_BODY_H = 60            # px: smaller people are tracked but get no re-ID crop
FACE_MIN_BODY_H = 140      # px: no face search on people shorter than this (head < ~40 px)
EDGE = 4                   # px: a box touching the frame edge is cut off
CARRIED = (27, 28, 31, 33, 73, 77)   # backpack, umbrella, handbag, suitcase, laptop, cell phone: crops kept for search
OBJ_MIN_SCORE = 0.5
OBJ_EVERY_S = 10.0         # one crop per object place (class + ~80 px cell) per this many seconds
OBJ_CROP_PX = 112


@dataclass
class Cand:
    t: float
    quality: float
    crop: np.ndarray


@dataclass
class TrackCues:
    crops: list[Cand] = field(default_factory=list)
    last_crop_t: float = -1e9
    faces: list[dict] = field(default_factory=list)
    last_face_t: float = -1e9


def frames(path: Path, every: int):
    """(time from the first keyframe, index, RGB frame) for every `every`-th frame."""
    with av.open(str(path)) as box:
        stream = box.streams.video[0]
        stream.codec_context.thread_type = 'AUTO'
        first, idx = None, -1
        for frame in box.decode(stream):
            if frame.time is None:
                continue
            if first is None:
                if not frame.key_frame:
                    continue
                first = frame.time
            idx += 1
            if idx % every:
                continue
            yield frame.time - first, idx, frame.to_ndarray(format='rgb24')


def video_fps(path: Path) -> float:
    with av.open(str(path)) as box:
        s = box.streams.video[0]
        return float(s.average_rate or s.guessed_rate or 25)


def body_quality(crop: np.ndarray, box, w: int, h: int) -> float:
    cut = box[0] < EDGE or box[1] < EDGE or box[2] > w - EDGE or box[3] > h - EDGE
    return cues.sharpness(crop) * min(1.0, crop.shape[0] / 300) * (0.5 if cut else 1.0)


def keep_best(cands: list[Cand], new: Cand) -> None:
    cands.append(new)
    if len(cands) > KEEP_CROPS:
        cands.pop(min(range(len(cands)), key=lambda i: cands[i].quality))


def crop_of(img: np.ndarray, box) -> np.ndarray:
    x1, y1, x2, y2 = [int(round(v)) for v in box[:4]]
    return img[max(0, y1):max(0, y2), max(0, x1):max(0, x2)].copy()


def scan(path: Path, cam: int, start_clock: float, detector, level: str, fps_wanted: float,
         reid=None, faces: cues.Faces | None = None) -> dict:
    fps = video_fps(path)
    every = max(1, round(fps / fps_wanted))
    tracker = Tracker()
    extra: dict[int, TrackCues] = {}
    objects = []
    obj_last: dict = {}
    timing = {'decode': 0.0, 'detect': 0.0, 'track': 0.0, 'crops': 0.0, 'faces': 0.0, 'reid': 0.0}
    batch, n_frames, media_s = [], 0, 0.0
    t_dec = time.perf_counter()

    def flush():
        nonlocal n_frames
        t0 = time.perf_counter()
        dets = detector([b[2] for b in batch])
        timing['detect'] += time.perf_counter() - t0
        for (rel, fi, img), d in zip(batch, dets):
            n_frames += 1
            people = d[d[:, 5] == 1] if len(d) else d
            for o in (d[d[:, 5] != 1] if len(d) else []):
                rec = {'t': start_clock + rel, 'fi': fi, 'box': o[:4].tolist(), 'score': float(o[4]), 'cls': int(o[5])}
                if int(o[5]) in CARRIED and o[4] >= OBJ_MIN_SCORE:
                    cell = (int(o[5]), int((o[0] + o[2]) / 160), int((o[1] + o[3]) / 160))
                    if start_clock + rel - obj_last.get(cell, -1e9) >= OBJ_EVERY_S:
                        obj_last[cell] = start_clock + rel
                        crop = crop_of(img, o)
                        if crop.size:
                            scale = OBJ_CROP_PX / max(crop.shape[:2])
                            rec['crop'] = cv2.resize(crop, (max(1, int(crop.shape[1] * scale)), max(1, int(crop.shape[0] * scale)))) if scale < 1 else crop
                            rec['hist'] = cues.colour_hist(rec['crop'], (0.0, 1.0))
                objects.append(rec)
            t1 = time.perf_counter()
            updated = tracker.step(people, start_clock + rel, fi)
            timing['track'] += time.perf_counter() - t1
            if level != 'detect':
                add_cues(img, updated, start_clock + rel, extra, faces if level == 'full' else None, timing,
                         FACE_EVERY_S if cam == 1 else FACE_EVERY_OTHER_S)
        batch.clear()

    for rel, fi, img in frames(path, every):
        timing['decode'] += time.perf_counter() - t_dec
        media_s = rel
        batch.append((rel, fi, img))
        if len(batch) == 8:
            flush()
        t_dec = time.perf_counter()
    if batch:
        flush()
    tracks = tracker.close()
    out_tracks = finish_tracks(tracks, extra, cam, reid, timing)
    return {'file': str(path), 'cam': cam, 'start': start_clock, 'fps': fps, 'every': every, 'level': level,
            'media_s': media_s, 'frames': n_frames, 'timing': timing, 'tracks': out_tracks, 'objects': objects}


def add_cues(img, updated, t, extra, faces, timing, face_every: float) -> None:
    h, w = img.shape[:2]
    for tr in updated:
        box = tr.box
        bh = box[3] - box[1]
        cue = extra.setdefault(tr.tid, TrackCues())
        t0 = time.perf_counter()
        if bh >= MIN_BODY_H and t - cue.last_crop_t >= CROP_EVERY_S:
            crop = crop_of(img, box)
            if crop.size:
                keep_best(cue.crops, Cand(t, body_quality(crop, box, w, h), crop))
                cue.last_crop_t = t
        timing['crops'] += time.perf_counter() - t0
        enough = len(cue.faces) >= GOOD_FACES and min(cues.face_quality(f) for f in cue.faces) > 2.0
        if faces is not None and not enough and bh >= FACE_MIN_BODY_H and t - cue.last_face_t >= face_every:
            t1 = time.perf_counter()
            f = faces.in_person(img, box)
            cue.last_face_t = t
            if f:
                f['t'] = t
                cue.faces.append(f)
                if len(cue.faces) > 5:
                    cue.faces.pop(min(range(len(cue.faces)), key=lambda i: cues.face_quality(cue.faces[i])))
            timing['faces'] += time.perf_counter() - t1


def finish_tracks(tracks, extra, cam, reid, timing) -> list[dict]:
    out = []
    for tr in tracks:
        cue = extra.get(tr.tid, TrackCues())
        crops = sorted(cue.crops, key=lambda c: c.t)
        body = None
        if reid is not None and crops:
            t0 = time.perf_counter()
            feats = reid([c.crop for c in crops])
            timing['reid'] += time.perf_counter() - t0
            body = feats.mean(0)
            body /= np.linalg.norm(body) + 1e-9
        ups, lows = zip(*[cues.clothes(c.crop) for c in crops]) if crops else ((), ())
        obs = np.array(tr.obs, np.float64)
        out.append({
            'cam': cam, 'tid': tr.tid, 't0': float(obs[0, 0]), 't1': float(obs[-1, 0]), 'obs': obs,
            'body': body, 'upper': np.mean(ups, 0) if ups else None, 'lower': np.mean(lows, 0) if lows else None,
            'crops': [(c.t, c.quality, c.crop) for c in crops],
            'faces': [{k: v for k, v in f.items()} for f in sorted(cue.faces, key=cues.face_quality, reverse=True)],
        })
    return out


def clock_seconds(text: str) -> float:
    return datetime.strptime(text, '%Y-%m-%dT%H:%M:%S').timestamp()


def main() -> None:
    from det import make_detector   # noqa: PLC0415 - heavy import only when run
    ap = argparse.ArgumentParser()
    ap.add_argument('mp4', type=Path)
    ap.add_argument('--cam', type=int, required=True)
    ap.add_argument('--start', required=True, help='recorder clock of the first keyframe (before --offset)')
    ap.add_argument('--offset', type=float, default=0.0, help='seconds to add to --start (OSD alignment)')
    ap.add_argument('--fps', type=float, default=5.0)
    ap.add_argument('--level', choices=('detect', 'reid', 'full'), default='full')
    ap.add_argument('--backend', default='torch')
    args = ap.parse_args()
    detector = make_detector(args.backend)
    reid = faces = None
    if args.level != 'detect':
        from reid import BodyReID   # noqa: PLC0415
        reid = BodyReID()
    if args.level == 'full':
        faces = cues.Faces()
    t0 = time.perf_counter()
    res = scan(args.mp4, args.cam, clock_seconds(args.start) + args.offset, detector, args.level, args.fps, reid, faces)
    res['wall_s'] = time.perf_counter() - t0
    dest = SIM / 'tracks' / f'{args.mp4.stem}-{args.level}.pkl'
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open('wb') as fh:
        pickle.dump(res, fh)
    print(f"{args.mp4.name}: {res['media_s']:.0f}s media in {res['wall_s']:.0f}s "
          f"(x{res['media_s'] / max(res['wall_s'], 1e-6):.1f}), {len(res['tracks'])} tracks, timing "
          + ' '.join(f'{k}={v:.1f}' for k, v in res['timing'].items()))


if __name__ == '__main__':
    main()
