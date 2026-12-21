"""Step 2: pseudo ground truth from the strongest local models (teachers), fused with weighted box fusion.

Per teacher: whole frame + 2x2 overlapping tiles joined (WBF, max score), so small people seen only in a
tile survive. Across teachers: WBF averaging, so a person only one teacher sees gets a lower score.
Fused score >= SURE  -> ground-truth person;  UNSURE <= score < SURE -> 'ignore' (neither hit nor miss);
boxes shorter than MIN_H px -> ignore (too small for anyone to judge).
Writes nvr-lab-testset/eval/truth-pseudo.json and the review set for mark.html (export_review).

Usage: .venv\\Scripts\\python.exe fuse_teacher.py [--review 60]
"""
from __future__ import annotations

import argparse
import shutil
from datetime import datetime, timezone

import numpy as np
from ensemble_boxes import weighted_boxes_fusion

from common import CAMERAS, FRAMES, H, PREDS, REVIEW, TESTSET_EVAL, W, frame_index, load_json, save_json
from metrics import iou_matrix

TEACHERS = [  # (prediction file, weight)
    ('dfine-x-obj2coco@640-tiles-cuda.json', 2.0),
    ('rfdetr-l-704@704-tiles-cuda.json', 2.0),
    ('dfine-l-obj2coco@640-tiles-cuda.json', 1.0),
]
SURE, UNSURE, MIN_H = 0.50, 0.25, 16
NESTED = 0.6
SCALE = np.array([W, H, W, H], float)


def norm(b) -> tuple[list, list]:
    b = np.asarray(b, float).reshape(-1, 5)
    return (np.clip(b[:, :4] / SCALE, 0, 1)).tolist(), b[:, 4].tolist()


def one_teacher(entry) -> np.ndarray:
    boxes, scores, labels = [], [], []
    for part in ('whole', 'tiles'):
        bx, sc = norm(entry[part])
        boxes.append(bx); scores.append(sc); labels.append([0] * len(sc))
    if not any(scores):
        return np.zeros((0, 5))
    b, s, _ = weighted_boxes_fusion(boxes, scores, labels, iou_thr=0.6, skip_box_thr=0.05, conf_type='max')
    return np.column_stack([b * SCALE, s]) if len(b) else np.zeros((0, 5))


def fuse(per_teacher: list[np.ndarray], weights: list[float]) -> np.ndarray:
    boxes = [(t[:, :4] / SCALE).clip(0, 1).tolist() for t in per_teacher]
    scores = [t[:, 4].tolist() for t in per_teacher]
    labels = [[0] * len(t) for t in per_teacher]
    if not any(scores):
        return np.zeros((0, 5))
    b, s, _ = weighted_boxes_fusion(boxes, scores, labels, weights=weights, iou_thr=0.55, skip_box_thr=0.05,
                                    conf_type='avg')
    return np.column_stack([b * SCALE, s]) if len(b) else np.zeros((0, 5))


def disagreement(per_teacher: list[np.ndarray]) -> int:
    """People (score >= SURE) one teacher sees and another does not."""
    sure = [t[t[:, 4] >= SURE] for t in per_teacher]
    miss = 0
    for i, a in enumerate(sure):
        for j, b in enumerate(sure):
            if i != j and len(a):
                miss += int((iou_matrix(a, b).max(axis=1) < 0.5).sum()) if len(b) else len(a)
    return miss


def inside(a, b) -> float:
    """How much of box a lies inside box b."""
    iw = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    ih = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    return iw * ih / max((a[2] - a[0]) * (a[3] - a[1]), 1e-9)


def drop_parts(sure: np.ndarray, unsure: np.ndarray) -> np.ndarray:
    """Unsure boxes that are mostly inside a sure box or a bigger unsure box are parts or duplicates: drop them."""
    area = lambda b: (b[2] - b[0]) * (b[3] - b[1])
    keep = []
    for i, u in enumerate(unsure):
        if any(inside(u, s) > NESTED for s in sure):
            continue
        if any(j != i and area(o) > area(u) and inside(u, o) > NESTED for j, o in enumerate(unsure)):
            continue
        keep.append(i)
    return unsure[keep] if len(unsure) else unsure


def export_review(frames, truth, hard, n: int) -> list[str]:
    """The n hardest frames (half per camera), with teacher marks, in the format mark.html reads and saves."""
    REVIEW.mkdir(parents=True, exist_ok=True)
    chosen = []
    for cam in CAMERAS:
        mine = sorted((f for f in frames if f['camera'] == cam), key=lambda f: -hard[f['name']])
        chosen += mine[: n // len(CAMERAS)]
    now = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
    for f in chosen:
        name, t = f['name'], truth[f['name']]
        dest = REVIEW / f'{name}.json'
        if dest.exists() and 'markedAt' in load_json(dest):
            continue                                  # already checked by a person: never overwrite
        shutil.copy(FRAMES / f'{name}.jpg', REVIEW / f'{name}.jpg')
        mark = lambda b, label: {'label': label, 'x': round(b[0] / W, 4), 'y': round(b[1] / H, 4),
                                 'w': round((b[2] - b[0]) / W, 4), 'h': round((b[3] - b[1]) / H, 4)}
        save_json(dest, {
            'camera': CAMERAS[f['camera']], 'width': W, 'height': H, 'savedAt': now,
            'marks': [mark(b, 'person') for b in t['boxes']] + [mark(b, 'person?') for b in t['ignore']],
            'checked': ['person'],
            'source': 'teacher pseudo-labels (D-FINE X + RF-DETR L + D-FINE L, fused): NOT checked by a person yet',
        })
    return [f['name'] for f in chosen]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--review', type=int, default=60)
    args = ap.parse_args()
    frames = frame_index()
    preds = [(load_json(PREDS / f)['frames'], w) for f, w in TEACHERS if (PREDS / f).exists()]
    print('teachers:', [f for f, _ in TEACHERS if (PREDS / f).exists()])
    truth, hard = {}, {}
    for f in frames:
        n = f['name']
        per = [one_teacher(p[n]) for p, _ in preds]
        fused = fuse(per, [w for _, w in preds])
        tall = (fused[:, 3] - fused[:, 1]) >= MIN_H if len(fused) else np.zeros(0, bool)
        sure = (fused[:, 4] >= SURE) & tall if len(fused) else tall
        unsure = (fused[:, 4] >= UNSURE) & ~sure if len(fused) else tall
        ign = drop_parts(fused[sure, :4], fused[unsure, :4]) if len(fused) else np.zeros((0, 4))
        unsure_n = len(ign)
        truth[n] = {'boxes': np.round(fused[sure, :4], 1).tolist(), 'ignore': np.round(ign, 1).tolist(),
                    'scores': np.round(fused[sure, 4], 3).tolist()}
        hard[n] = 2 * unsure_n + disagreement(per) + (1 if int(sure.sum()) >= 4 else 0)
    save_json(TESTSET_EVAL / 'truth-pseudo.json', {
        'note': 'PSEUDO ground truth from teacher models (not checked by a person). boxes: people; ignore: unsure.',
        'teachers': [f for f, _ in TEACHERS], 'sure': SURE, 'unsure': UNSURE, 'min_h': MIN_H, 'frames': truth})
    names = export_review(frames, truth, hard, args.review)
    save_json(TESTSET_EVAL / 'review-set.json', names)
    people = sum(len(t['boxes']) for t in truth.values())
    print(f'{len(truth)} frames, {people} people, {sum(len(t["ignore"]) for t in truth.values())} unsure, '
          f'{sum(1 for t in truth.values() if not t["boxes"] and not t["ignore"])} empty; review set {len(names)}')


if __name__ == '__main__':
    main()
