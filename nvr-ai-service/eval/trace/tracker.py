"""A small ByteTrack-style tracker for one camera: IoU matching with constant-velocity prediction,
high-score detections first, then low-score ones to keep tracks alive through partial occlusion.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from scipy.optimize import linear_sum_assignment

HIGH = 0.5          # detections that may start a track
LOW = 0.25          # detections that may only continue one
MATCH_IOU = 0.25
MAX_LOST_S = 2.0    # a track not seen for this long ends
MIN_HITS = 3        # a track needs this many matches to be kept


@dataclass
class Track:
    tid: int
    box: np.ndarray                  # x1, y1, x2, y2
    t: float
    vel: np.ndarray = field(default_factory=lambda: np.zeros(4))
    hits: int = 1
    obs: list = field(default_factory=list)   # (t, frame_index, x1, y1, x2, y2, score)

    def predict(self, t: float) -> np.ndarray:
        return self.box + self.vel * (t - self.t)

    def update(self, box: np.ndarray, t: float, fi: int, score: float) -> None:
        dt = max(t - self.t, 1e-3)
        new_vel = (box - self.box) / dt
        self.vel = 0.6 * self.vel + 0.4 * new_vel if self.hits > 1 else new_vel * 0.5
        self.box, self.t, self.hits = box, t, self.hits + 1
        self.obs.append((t, fi, *map(float, box), float(score)))


def iou_matrix(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    if len(a) == 0 or len(b) == 0:
        return np.zeros((len(a), len(b)))
    x1 = np.maximum(a[:, None, 0], b[None, :, 0])
    y1 = np.maximum(a[:, None, 1], b[None, :, 1])
    x2 = np.minimum(a[:, None, 2], b[None, :, 2])
    y2 = np.minimum(a[:, None, 3], b[None, :, 3])
    inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
    area_a = (a[:, 2] - a[:, 0]) * (a[:, 3] - a[:, 1])
    area_b = (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1])
    return inter / (area_a[:, None] + area_b[None, :] - inter + 1e-6)


def _match(tracks: list[Track], dets: np.ndarray, t: float) -> tuple[list[tuple[int, int]], list[int], list[int]]:
    if not tracks or len(dets) == 0:
        return [], list(range(len(tracks))), list(range(len(dets)))
    preds = np.stack([tr.predict(t) for tr in tracks])
    iou = iou_matrix(preds, dets[:, :4])
    rows, cols = linear_sum_assignment(-iou)
    pairs = [(r, c) for r, c in zip(rows, cols) if iou[r, c] >= MATCH_IOU]
    used_r, used_c = {r for r, _ in pairs}, {c for _, c in pairs}
    return pairs, [r for r in range(len(tracks)) if r not in used_r], [c for c in range(len(dets)) if c not in used_c]


class Tracker:
    def __init__(self):
        self.active: list[Track] = []
        self.finished: list[Track] = []
        self.next_id = 1

    def step(self, dets: np.ndarray, t: float, fi: int) -> list[Track]:
        """dets: (n, >=5) x1, y1, x2, y2, score. Returns the tracks updated in this frame."""
        high = dets[dets[:, 4] >= HIGH] if len(dets) else dets
        low = dets[(dets[:, 4] >= LOW) & (dets[:, 4] < HIGH)] if len(dets) else dets
        pairs, lost, new = _match(self.active, high, t)
        updated = []
        for r, c in pairs:
            self.active[r].update(high[c, :4], t, fi, high[c, 4])
            updated.append(self.active[r])
        rest = [self.active[r] for r in lost]
        pairs2, _, _ = _match(rest, low, t)
        for r, c in pairs2:
            rest[r].update(low[c, :4], t, fi, low[c, 4])
            updated.append(rest[r])
        for c in new:
            tr = Track(self.next_id, high[c, :4].copy(), t)
            tr.obs.append((t, fi, *map(float, high[c, :4]), float(high[c, 4])))
            self.next_id += 1
            self.active.append(tr)
            updated.append(tr)
        self._retire(t)
        return updated

    def _retire(self, t: float) -> None:
        keep = []
        for tr in self.active:
            if t - tr.t > MAX_LOST_S:
                if tr.hits >= MIN_HITS:
                    self.finished.append(tr)
            else:
                keep.append(tr)
        self.active = keep

    def close(self) -> list[Track]:
        self.finished.extend(tr for tr in self.active if tr.hits >= MIN_HITS)
        self.active = []
        return self.finished
