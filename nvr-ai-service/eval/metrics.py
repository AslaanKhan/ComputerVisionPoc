"""Person-detection metrics against (pseudo) ground truth. Boxes are [x1, y1, x2, y2] in 1080p pixels.

Ground truth per frame: {'boxes': [[x1,y1,x2,y2],...], 'ignore': [[...], ...]} where 'ignore' holds the
teacher's unsure people: a detection matching one counts neither as right nor as wrong (COCO 'crowd'-like).
"""
from __future__ import annotations

import numpy as np

SMALL_PX = 64          # a person shorter than this (at 1080p) is "small"
CROWD_N = 4            # a frame with at least this many people is "crowded"
IOU_THRESHOLDS = np.round(np.arange(0.5, 0.96, 0.05), 2)


def iou_matrix(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    if len(a) == 0 or len(b) == 0:
        return np.zeros((len(a), len(b)))
    a, b = a[:, None, :4], b[None, :, :4]
    iw = np.clip(np.minimum(a[..., 2], b[..., 2]) - np.maximum(a[..., 0], b[..., 0]), 0, None)
    ih = np.clip(np.minimum(a[..., 3], b[..., 3]) - np.maximum(a[..., 1], b[..., 1]), 0, None)
    inter = iw * ih
    area = lambda x: (x[..., 2] - x[..., 0]) * (x[..., 3] - x[..., 1])
    return inter / np.maximum(area(a) + area(b) - inter, 1e-9)


def _arr(boxes) -> np.ndarray:
    return np.asarray(boxes, dtype=np.float64).reshape(-1, len(boxes[0]) if len(boxes) else 4)


def match_frame(dets: np.ndarray, gt: np.ndarray, ign: np.ndarray, thr: float):
    """Greedy COCO matching by score. Returns (per-detection: 1 TP, 0 FP, -1 ignored; per-gt matched flags)."""
    order = np.argsort(-dets[:, 4]) if len(dets) else np.array([], int)
    status = np.zeros(len(dets), int)
    taken = np.zeros(len(gt), bool)
    ious = iou_matrix(dets, gt)
    ious_ign = iou_matrix(dets, ign)
    for d in order:
        best, bj = thr, -1
        for j in range(len(gt)):
            if not taken[j] and ious[d, j] >= best:
                best, bj = ious[d, j], j
        if bj >= 0:
            taken[bj] = True
            status[d] = 1
        elif len(ign) and ious_ign[d].max() >= 0.5:
            status[d] = -1
    return status, taken


def average_precision(preds: dict, truth: dict, names: list[str], thr: float) -> float:
    scores, tps, n_gt = [], [], 0
    for n in names:
        d = _arr(preds.get(n, [])) if preds.get(n) else np.zeros((0, 5))
        g = _arr(truth[n]['boxes']) if truth[n]['boxes'] else np.zeros((0, 4))
        i = _arr(truth[n]['ignore']) if truth[n].get('ignore') else np.zeros((0, 4))
        status, _ = match_frame(d, g, i, thr)
        keep = status >= 0
        scores.append(d[keep, 4] if len(d) else np.zeros(0))
        tps.append(status[keep] == 1)
        n_gt += len(g)
    if n_gt == 0:
        return float('nan')
    s, t = np.concatenate(scores), np.concatenate(tps)
    o = np.argsort(-s, kind='mergesort')
    t = t[o]
    tp, fp = np.cumsum(t), np.cumsum(~t)
    rec = tp / n_gt
    prec = tp / np.maximum(tp + fp, 1e-9)
    prec = np.maximum.accumulate(prec[::-1])[::-1] if len(prec) else prec
    ap = 0.0
    for r in np.linspace(0, 1, 101):
        idx = np.searchsorted(rec, r, side='left')
        ap += prec[idx] if idx < len(prec) else 0.0
    return ap / 101


def best_f1_threshold(preds, truth, names) -> float:
    """The score threshold with the best F1 at IoU 0.5 (each model is judged at its own best setting)."""
    best = (-1.0, 0.5)
    for thr in np.round(np.arange(0.10, 0.91, 0.025), 3):
        tp = fp = fn = 0
        for n in names:
            d = _arr([b for b in preds.get(n, []) if b[4] >= thr]) if preds.get(n) else np.zeros((0, 5))
            d = d if d.size else np.zeros((0, 5))
            g = _arr(truth[n]['boxes']) if truth[n]['boxes'] else np.zeros((0, 4))
            i = _arr(truth[n]['ignore']) if truth[n].get('ignore') else np.zeros((0, 4))
            st, taken = match_frame(d, g, i, 0.5)
            tp += int((st == 1).sum()); fp += int((st == 0).sum()); fn += int((~taken).sum())
        f1 = 2 * tp / max(2 * tp + fp + fn, 1)
        if f1 > best[0]:
            best = (f1, float(thr))
    return best[1]


def _union(a, b):
    return np.array([min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])])


def near_pairs(g: np.ndarray):
    """Pairs of people standing together: boxes overlapping, or apart by less than a third of the smaller width."""
    out = []
    for i in range(len(g)):
        for j in range(i + 1, len(g)):
            a, b = g[i], g[j]
            gap = max(a[0] - b[2], b[0] - a[2], 0) + max(a[1] - b[3], b[1] - a[3], 0)
            if gap <= min(a[2] - a[0], b[2] - b[0]) / 3:
                out.append((i, j))
    return out


def operating_stats(preds, truth, names, thr: float) -> dict:
    """Recall overall / small / crowded, false alarms per empty frame, merges, at one score threshold."""
    c = dict(tp=0, fp=0, gt=0, small_gt=0, small_hit=0, crowd_gt=0, crowd_hit=0, empty_frames=0, empty_fp=0,
             pairs=0, pairs_merged=0, pairs_both=0)
    for n in names:
        d = _arr([b for b in preds.get(n, []) if b[4] >= thr]) if preds.get(n) else np.zeros((0, 5))
        d = d if d.size else np.zeros((0, 5))
        g = _arr(truth[n]['boxes']) if truth[n]['boxes'] else np.zeros((0, 4))
        i = _arr(truth[n]['ignore']) if truth[n].get('ignore') else np.zeros((0, 4))
        st, taken = match_frame(d, g, i, 0.5)
        c['tp'] += int((st == 1).sum()); c['fp'] += int((st == 0).sum()); c['gt'] += len(g)
        small = (g[:, 3] - g[:, 1]) < SMALL_PX if len(g) else np.zeros(0, bool)
        c['small_gt'] += int(small.sum()); c['small_hit'] += int((taken & small).sum())
        if len(g) >= CROWD_N:
            c['crowd_gt'] += len(g); c['crowd_hit'] += int(taken.sum())
        if len(g) == 0 and len(i) == 0:
            c['empty_frames'] += 1; c['empty_fp'] += int((st == 0).sum())
        for a, b in near_pairs(g):
            c['pairs'] += 1
            c['pairs_both'] += int(taken[a] and taken[b])
            u = _union(g[a], g[b])[None]
            if len(d):
                iu = iou_matrix(d, u)[:, 0]
                ia = iou_matrix(d, g[[a, b]])
                merged = (iu >= 0.6) & (ia.max(axis=1) < 0.5)
                c['pairs_merged'] += int(merged.any() and not (taken[a] and taken[b]))
    r = lambda x, y: round(x / y, 4) if y else None
    return {'threshold': thr, 'precision': r(c['tp'], c['tp'] + c['fp']), 'recall': r(c['tp'], c['gt']),
            'recall_small': r(c['small_hit'], c['small_gt']), 'recall_crowd': r(c['crowd_hit'], c['crowd_gt']),
            'fp_per_empty_frame': r(c['empty_fp'], c['empty_frames']), 'merge_rate': r(c['pairs_merged'], c['pairs']),
            'pairs_both_found': r(c['pairs_both'], c['pairs']), 'counts': c}


def evaluate(preds: dict, truth: dict, names: list[str], thr: float | None = None) -> dict:
    ap50 = average_precision(preds, truth, names, 0.5)
    ap = float(np.mean([average_precision(preds, truth, names, t) for t in IOU_THRESHOLDS]))
    if thr is None:
        thr = best_f1_threshold(preds, truth, names)
    return {'frames': len(names), 'AP50': round(ap50, 4), 'AP50_95': round(ap, 4), **operating_stats(preds, truth, names, thr)}
