"""Cross-camera linking of tracklets, learning the camera map, and identity building.

Inputs: nvr-lab-testset/trace-sim/tracks/*-full.pkl (scan.py) and state/align.json (osd.py).
No labels are needed to calibrate:
- negatives: two tracklets on one camera at the same time are two different people;
- positives: fragments of one track stitched on one camera, and cross-camera pairs whose faces match strongly.
"""
from __future__ import annotations

import pickle
from dataclasses import dataclass
from pathlib import Path

import numpy as np

import cues

SIM = Path(__file__).resolve().parents[3] / 'nvr-lab-testset' / 'trace-sim'
MIN_DUR_S = 1.0
FACE_SURE = 0.50          # SFace cosine treated as a sure match (lab KEEP_AT); 0.363 is OpenCV's same-person line
MAX_WALK_S = 180.0        # longest camera-to-camera gap considered a direct transition
OVERLAP_S = 1.5           # tracklets of one person on two cameras overlapping by more than this: overlapping views


@dataclass
class Tl:
    key: str                  # '<cam>:<file stem>:<tid>'
    cam: int
    t0: float
    t1: float
    body: np.ndarray | None
    upper: np.ndarray | None
    lower: np.ndarray | None
    faces: list
    obs: np.ndarray
    crops: list
    window: int = 0

    @property
    def face(self) -> np.ndarray | None:
        return self.faces[0]['feat'] if self.faces else None

    @property
    def height(self) -> float:
        return float(np.median(self.obs[:, 5] - self.obs[:, 3]))


def load(paths: list[Path], align: dict) -> list[Tl]:
    out = []
    for p in paths:
        res = pickle.loads(p.read_bytes())
        stem = Path(res['file']).stem
        shift = align.get(stem, 0.0)
        for t in res['tracks']:
            if t['t1'] - t['t0'] < MIN_DUR_S or t['body'] is None:
                continue
            obs = t['obs'].copy()
            obs[:, 0] += shift
            out.append(Tl(f"{res['cam']}:{stem}:{t['tid']}", res['cam'], t['t0'] + shift, t['t1'] + shift, t['body'],
                          t['upper'], t['lower'], t['faces'], obs, t['crops']))
    return out


def body_sim(a: Tl, b: Tl) -> float:
    return float(a.body @ b.body)


def clothes_sim(a: Tl, b: Tl) -> float:
    if a.upper is None or b.upper is None:
        return 0.0
    return 0.6 * cues.hist_sim(a.upper, b.upper) + 0.4 * cues.hist_sim(a.lower, b.lower)


def face_sim(a: Tl, b: Tl) -> float | None:
    if not a.faces or not b.faces:
        return None
    return max(float(fa['feat'] @ fb['feat']) for fa in a.faces[:3] for fb in b.faces[:3])


def negatives(tls: list[Tl]) -> list[tuple[Tl, Tl]]:
    """Pairs on one camera that overlap in time by at least 1 s: certainly two people."""
    out = []
    by_cam: dict[int, list[Tl]] = {}
    for t in tls:
        by_cam.setdefault(t.cam, []).append(t)
    for group in by_cam.values():
        group.sort(key=lambda t: t.t0)
        for i, a in enumerate(group):
            for b in group[i + 1:]:
                if b.t0 > a.t1 - 1:
                    break
                out.append((a, b))
    return out


def gap(a: Tl, b: Tl) -> float:
    """Seconds from a's end to b's start (negative: they overlap)."""
    return b.t0 - a.t1


def score(a: Tl, b: Tl, w: dict) -> tuple[float, str]:
    """Combined same-person score (log-odds-like) and the cue that carried it."""
    s = w['body'] * (body_sim(a, b) - w['body0']) + w['clothes'] * (clothes_sim(a, b) - w['clothes0'])
    cue = 'body+clothes'
    f = face_sim(a, b)
    if f is not None:
        s += w['face'] * (f - cues.SAME_PERSON)
        if f >= FACE_SURE:
            cue = 'face'
    return s, cue


def calibrate(tls: list[Tl]) -> dict:
    """Weights from the impostor (negative) distributions: each cue is centred at its 99th impostor percentile."""
    neg = negatives(tls)
    if len(neg) < 20:
        return {'body': 10.0, 'body0': 0.6, 'clothes': 4.0, 'clothes0': 0.6, 'face': 12.0, 'n_neg': len(neg)}
    b = np.array([body_sim(x, y) for x, y in neg])
    c = np.array([clothes_sim(x, y) for x, y in neg])
    return {'body': 10.0, 'body0': float(np.percentile(b, 99)), 'clothes': 4.0, 'clothes0': float(np.percentile(c, 99)),
            'face': 12.0, 'n_neg': len(neg), 'neg_body_p50': float(np.median(b)), 'neg_clothes_p50': float(np.median(c))}


# ---- camera map ------------------------------------------------------------------------------------------
def candidate_pairs(tls: list[Tl], w: dict, min_score: float = 0.0) -> list[dict]:
    """Every cross-camera pair within MAX_WALK_S (either order), with its score, gap and cue."""
    tls = sorted(tls, key=lambda t: t.t0)
    out = []
    for i, a in enumerate(tls):
        for b in tls[i + 1:]:
            if b.t0 - a.t1 > MAX_WALK_S:
                break
            if a.cam == b.cam:
                continue
            s, cue = score(a, b, w)
            if s >= min_score:
                first, second = (a, b) if a.t0 <= b.t0 else (b, a)
                out.append({'a': first, 'b': second, 'score': s, 'gap': gap(first, second), 'cue': cue})
    return out


def mutual_best(pairs: list[dict]) -> list[dict]:
    """Keep a pair only if each side has no better-scoring partner on the other side's camera."""
    best: dict[tuple[str, int], float] = {}
    for p in pairs:
        for x, y in ((p['a'], p['b']), (p['b'], p['a'])):
            k = (x.key, y.cam)
            best[k] = max(best.get(k, -1e9), p['score'])
    return [p for p in pairs if best[(p['a'].key, p['b'].cam)] == p['score'] and best[(p['b'].key, p['a'].cam)] == p['score']]


def learn_map(pairs: list[dict], sure: float) -> dict:
    """Edges from confident, mutually-best links: counts, walk-time quantiles, and overlap evidence."""
    edges: dict[tuple[int, int], list[float]] = {}
    for p in mutual_best([p for p in pairs if p['score'] >= sure]):
        key = tuple(sorted((p['a'].cam, p['b'].cam)))
        edges.setdefault(key, []).append(p['gap'])
    out = {}
    for (a, b), gaps in edges.items():
        g = np.array(gaps)
        out[f'{a}-{b}'] = {'n': len(g), 'overlap_share': float((g < -OVERLAP_S).mean()),
                           'gap_p10': float(np.percentile(g, 10)), 'gap_p50': float(np.median(g)),
                           'gap_p90': float(np.percentile(g, 90))}
    return out


# ---- traces ------------------------------------------------------------------------------------------------
@dataclass
class Hop:
    tl: Tl
    score: float
    cue: str
    gap: float


def neighbours(cam_map: dict, cam: int) -> dict[int, dict]:
    out = {}
    for key, e in cam_map.items():
        a, b = (int(x) for x in key.split('-'))
        if cam in (a, b):
            out[b if a == cam else a] = e
    return out


def focus_trace(target: Tl, tls: list[Tl], cam_map: dict, w: dict, accept: float, max_hops: int = 40) -> dict:
    """Focus mode: from the last sighting, look only at the map's next cameras inside their walk-time window;
    when that fails, widen once to every camera within MAX_WALK_S (re-acquire). Counts the tracklets looked at."""
    hops = [Hop(target, 0.0, 'start', 0.0)]
    used = {target.key}
    looked = 0
    cur = target
    for _ in range(max_hops):
        nb = neighbours(cam_map, cur.cam)
        pool = [t for t in tls if t.key not in used and t.cam in nb
                and nb[t.cam]['gap_p10'] - 5 <= gap(cur, t) <= max(nb[t.cam]['gap_p90'] * 1.5, 20)]
        pool += [t for t in tls if t.key not in used and t.cam == cur.cam and 0 <= gap(cur, t) <= 30]
        widened = False
        if not pool:
            pool = [t for t in tls if t.key not in used and -OVERLAP_S * 4 <= gap(cur, t) <= MAX_WALK_S]
            widened = True
        looked += len(pool)
        scored = sorted(((score(cur, t, w), t) for t in pool), key=lambda x: -x[0][0])
        # compare with the target's first (entrance) sighting too: drift guard
        best = None
        for (s, cue), t in scored[:5]:
            s0, cue0 = score(target, t, w)
            s_eff = 0.5 * s + 0.5 * s0
            if s_eff >= accept + (1.0 if widened else 0.0):
                best = Hop(t, s_eff, cue if s >= s0 else cue0, gap(cur, t))
                break
        if best is None:
            break
        hops.append(best)
        used.add(best.tl.key)
        cur = best.tl if best.tl.t1 > cur.t1 else cur
    return {'hops': hops, 'looked': looked}


def cluster_full(tls: list[Tl], w: dict, accept: float) -> list[list[Tl]]:
    """Full view: agglomerative linking of every tracklet (average-link over the pair score) with the rule that one
    identity cannot be on two cameras at once unless those cameras overlap. Returns identities (lists)."""
    pairs = sorted(candidate_pairs(tls, w, accept), key=lambda p: -p['score'])
    ident = {t.key: i for i, t in enumerate(tls)}
    members = {i: [t] for i, t in enumerate(tls)}
    for p in pairs:
        ia, ib = ident[p['a'].key], ident[p['b'].key]
        if ia == ib:
            continue
        if conflict(members[ia], members[ib]):
            continue
        members[ia].extend(members[ib])
        for t in members.pop(ib):
            ident[t.key] = ia
    return [sorted(m, key=lambda t: t.t0) for m in members.values()]


def conflict(a: list[Tl], b: list[Tl]) -> bool:
    """Same camera at the same time (two people), or two cameras at once when those views do not overlap."""
    for x in a:
        for y in b:
            ov = min(x.t1, y.t1) - max(x.t0, y.t0)
            if ov > 1.0 and (x.cam == y.cam or (x.cam, y.cam) not in OVERLAPPING and (y.cam, x.cam) not in OVERLAPPING):
                return True
    return False


OVERLAPPING: set[tuple[int, int]] = set()   # filled from the learned map (overlap_share high)
