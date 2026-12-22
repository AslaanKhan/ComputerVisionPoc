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


KEEP_CROPS = 3            # body pictures kept per tracklet after the scan (features are already computed)
CROP_MAX_H = 192


def _small(img: np.ndarray) -> np.ndarray:
    h = img.shape[0]
    if h <= CROP_MAX_H:
        return img
    import cv2  # noqa: PLC0415
    return cv2.resize(img, (max(1, int(img.shape[1] * CROP_MAX_H / h)), CROP_MAX_H), interpolation=cv2.INTER_AREA)


def load(paths: list[Path], align: dict) -> list[Tl]:
    out = []
    for p in paths:
        res = pickle.loads(p.read_bytes())
        out.extend(load_res(res, align.get(Path(res['file']).stem, 0.0)))
        del res
    return out


def load_res(res: dict, shift: float) -> list[Tl]:
    """Tracklets of one scan result, times moved by `shift` seconds, with slimmed body pictures."""
    out = []
    stem = Path(res['file']).stem
    for t in res['tracks']:
        if t['t1'] - t['t0'] < MIN_DUR_S or t['body'] is None:
            continue
        obs = t['obs'].copy()
        obs[:, 0] += shift
        crops = [(c[0] + shift, c[1], _small(c[2])) for c in sorted(t['crops'], key=lambda c: -c[1])[:KEEP_CROPS]]
        out.append(Tl(f"{res['cam']}:{stem}:{t['tid']}", res['cam'], t['t0'] + shift, t['t1'] + shift, t['body'],
                      t['upper'], t['lower'], t['faces'], obs, crops))
    return out


def late_shift(res: dict, align: dict) -> float:
    """Seconds to add to a scan made before its file's OSD clock was read (run_scans then assumed 1.0 s for cam-1
    chunks and 0 for full files); 0 when the scan already used the read offset."""
    if res.get('aligned'):
        return 0.0
    try:
        key = Path(res['file']).resolve().relative_to((SIM / 'video').resolve()).as_posix()
    except ValueError:
        return 0.0
    off = align.get(key, {}).get('offset_s')
    if off is None:
        return 0.0
    return off - (1.0 if 'chunks' in key else 0.0)


def body_sim(a: Tl, b: Tl) -> float:
    return float(a.body @ b.body)


def clothes_sim(a: Tl, b: Tl) -> float:
    if a.upper is None or b.upper is None:
        return 0.0
    return 0.6 * cues.hist_sim(a.upper, b.upper) + 0.4 * cues.hist_sim(a.lower, b.lower)


FACE_MIN_SHARP = 6.0      # W1: a blurred back-of-head blob (sharpness 2.7) passed YuNet and matched a real face at 0.51


def usable_faces(t: Tl) -> list:
    return [f for f in t.faces if f['sharp'] >= FACE_MIN_SHARP][:3]


def face_sim(a: Tl, b: Tl) -> float | None:
    fa, fb = usable_faces(a), usable_faces(b)
    if not fa or not fb:
        return None
    return max(float(x['feat'] @ y['feat']) for x in fa for y in fb)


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
    """Same-person score: body and clothes similarity as robust z-scores against all pairs seen between the same
    two cameras (mostly different people), plus a face term when both have faces. Returns (score, main cue)."""
    key = (min(a.cam, b.cam), max(a.cam, b.cam))
    nb = w['norm'].get(key, w['norm_default'])
    zb = (body_sim(a, b) - nb[0]) / nb[1]
    zc = (clothes_sim(a, b) - nb[2]) / nb[3]
    s = zb + 0.5 * zc
    cue = 'body' if zb >= zc else 'clothes'
    f = face_sim(a, b)
    if f is not None:
        s += float(np.clip(w['face'] * (f - cues.SAME_PERSON), -4, 6))
        if f >= FACE_SURE:
            cue = 'face'
    return s, cue


def clothes_z(a: Tl, b: Tl, w: dict) -> float:
    nb = w['norm'].get((min(a.cam, b.cam), max(a.cam, b.cam)), w['norm_default'])
    return (clothes_sim(a, b) - nb[2]) / nb[3]


NORM_WINDOW_S = 900.0


def _robust(x: np.ndarray) -> tuple[float, float]:
    med = float(np.median(x))
    mad = float(np.median(np.abs(x - med))) * 1.4826
    return med, max(mad, 1e-3)


def calibrate(tls: list[Tl]) -> dict:
    """Per camera pair: median and MAD of body and clothes similarity over every pair within NORM_WINDOW_S.
    Almost all such pairs are two different people, so this is the impostor distribution of that pair of views."""
    tls = sorted(tls, key=lambda t: t.t0)
    sims: dict[tuple[int, int], list[tuple[float, float]]] = {}
    for i, a in enumerate(tls):
        for b in tls[i + 1:]:
            if b.t0 - a.t1 > NORM_WINDOW_S:
                break
            key = (min(a.cam, b.cam), max(a.cam, b.cam))
            sims.setdefault(key, []).append((body_sim(a, b), clothes_sim(a, b)))
    norm = {}
    allb, allc = [], []
    for key, v in sims.items():
        arr = np.array(v)
        allb.append(arr[:, 0])
        allc.append(arr[:, 1])
        if len(arr) >= 30:
            norm[key] = (*_robust(arr[:, 0]), *_robust(arr[:, 1]))
    default = (*_robust(np.concatenate(allb)), *_robust(np.concatenate(allc))) if allb else (0.6, 0.08, 0.6, 0.15)
    return {'norm': norm, 'norm_default': default, 'face': 6.0, 'pairs': {f'{k[0]}-{k[1]}': len(v) for k, v in sims.items()}}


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


def overlap_ratio(a: Tl, b: Tl) -> float:
    """Share of the shorter tracklet's time that the two tracklets are both visible."""
    ov = min(a.t1, b.t1) - max(a.t0, b.t0)
    return max(0.0, ov) / max(min(a.t1 - a.t0, b.t1 - b.t0), 1e-3)


MODE_WIDTH_S = 6.0        # true walks between two cameras bunch into a narrow band of gaps; chance matches spread out
GAP_RANGE_S = (-OVERLAP_S, MAX_WALK_S)
MIN_EDGE_N = 3
MIN_OVERLAP_N = 5
MIN_OVERLAP_SHARE = 0.006  # confident same-person pairs among all pairs seen at once on the two cameras; W1+W2:
#                            true overlaps (16-18, 2-13, 13-15, 4-13) 0.6-1.4 %, others mostly 0.1-0.4 %


def _mode(gaps: np.ndarray) -> tuple[int, float, float]:
    """Densest window of width max(MODE_WIDTH_S, 30 % of its centre): (count, lo, hi)."""
    best = (0, 0.0, 0.0)
    for g in gaps:
        width = max(MODE_WIDTH_S, 0.3 * abs(g))
        k = int(((gaps >= g) & (gaps <= g + width)).sum())
        if k > best[0]:
            best = (k, float(g), float(g + width))
    return best


def learn_map(pairs: list[dict], sure: float) -> dict:
    """Edges from confident, mutually-best links. Two kinds:
    overlap   - the two cameras see the same person at the same time (for over OVERLAP_S) at least MIN_EDGE_N times;
    walk a->b - the gaps from a to b bunch into one band well above what chance matches would give.
    Returns {'a-b': {...}} with direction a->b for walks (a's camera first)."""
    concurrent: dict[tuple[int, int], int] = {}
    for p in pairs:
        if p['gap'] < -OVERLAP_S:
            k = tuple(sorted((p['a'].cam, p['b'].cam)))
            concurrent[k] = concurrent.get(k, 0) + 1
    conf = mutual_best([p for p in pairs if p['score'] >= sure])
    by_pair: dict[tuple[int, int], list[dict]] = {}
    for p in conf:
        by_pair.setdefault((p['a'].cam, p['b'].cam), []).append(p)
    out = {}
    lo_r, hi_r = GAP_RANGE_S
    for (a, b), ps in by_pair.items():
        und = tuple(sorted((a, b)))
        ovl = [p for p in ps if p['gap'] < -OVERLAP_S]
        n_ovl = len(ovl) + sum(1 for q in by_pair.get((b, a), []) if q['gap'] < -OVERLAP_S)
        share = n_ovl / max(concurrent.get(und, 0), 1)
        if n_ovl >= MIN_OVERLAP_N and share >= MIN_OVERLAP_SHARE:
            e = out.setdefault(f'{und[0]}-{und[1]}', {'kind': 'overlap', 'n': 0, 'gap_p10': -OVERLAP_S * 4,
                                                      'gap_p50': 0.0, 'gap_p90': OVERLAP_S, 'overlap_share': 1.0,
                                                      'concurrent_pairs': concurrent.get(und, 0),
                                                      'confident_share': round(share, 4)})
            e['n'] += len(ovl)
        walks = np.array([p['gap'] for p in ps if -OVERLAP_S <= p['gap'] <= hi_r])
        if len(walks) < MIN_EDGE_N:
            continue
        k, lo, hi = _mode(walks)
        expected = len(walks) * (hi - lo) / (hi_r - lo_r)
        if k < MIN_EDGE_N or k < 3 * expected:
            continue
        band = walks[(walks >= lo) & (walks <= hi)]
        out[f'{a}>{b}'] = {'kind': 'walk', 'n': int(k), 'chance': round(float(expected), 2), 'all_confident': int(len(walks)),
                           'gap_p10': float(np.percentile(band, 10)), 'gap_p50': float(np.median(band)),
                           'gap_p90': float(np.percentile(band, 90)), 'overlap_share': 0.0}
    return out


# ---- traces ------------------------------------------------------------------------------------------------
@dataclass
class Hop:
    tl: Tl
    score: float
    cue: str
    gap: float


def neighbours(cam_map: dict, cam: int) -> dict[int, dict]:
    """Next cameras from `cam`: walks leaving it, plus overlapping views (gap window around zero)."""
    out = {}
    for key, e in cam_map.items():
        if e['kind'] == 'walk':
            a, b = (int(x) for x in key.split('>'))
            if a == cam:
                out[b] = e
        else:
            a, b = (int(x) for x in key.split('-'))
            if cam in (a, b):
                out.setdefault(b if a == cam else a, e)
    return out


FOCUS_ACCEPT = 2.5        # visual check on W1: true next-camera links scored 2.6-4.6, wrong ones mostly under 2
FOCUS_MARGIN = 0.8        # the best candidate must beat the runner-up on the same camera by this much
WIDE_ACCEPT = 3.5         # stricter when the map gives no candidate and we look at every camera
FULL_ACCEPT = 3.5
FULL_CLEAREST = 1.5       # the clearest views of the two identities must also agree
FULL_AVG = 2.0            # average-link floor when two identities merge in Full view (1.5 let P1 chain into 3 others)


def _pick(cands: list[tuple[float, str, Tl]], accept: float) -> tuple[float, str, Tl] | None:
    """Best candidate if it clears `accept` and the runner-up on the same camera by FOCUS_MARGIN."""
    if not cands:
        return None
    cands = sorted(cands, key=lambda x: -x[0])
    top = cands[0]
    rival = next((c for c in cands[1:] if c[2].cam == top[2].cam and c[2].t0 < top[2].t1 and top[2].t0 < c[2].t1 + 10), None)
    if top[0] < accept or (rival is not None and top[0] - rival[0] < FOCUS_MARGIN):
        return None
    return top


SEAT_S = 900.0            # a person who sat down: a later tracklet starting where the last one ended
SEAT_BONUS = 0.5
CLOTHES_VETO_Z = -1.0     # W1: seat memory joined a brown-shirt man to a white-shirt man at the same desk


def near_end(a: Tl, b: Tl) -> bool:
    end, start = a.obs[-1, 2:6], b.obs[0, 2:6]
    size = max(end[3] - end[1], 1.0)
    return bool(np.hypot((end[0] + end[2] - start[0] - start[2]) / 2, (end[1] + end[3] - start[1] - start[3]) / 2) <= size)


def focus_trace(target: Tl, tls: list[Tl], cam_map: dict, w: dict, max_hops: int = 40) -> dict:
    """Focus mode: from the last sighting, look only at the map's next cameras inside their walk-time window (and the
    same camera a little later, for track splits); when that gives nothing, widen once to every camera within
    MAX_WALK_S with a stricter bar. Each candidate is scored half against the current sighting and half against the
    first one (drift guard). When the accepted sighting has a twin on an overlapping camera at the same time, both are
    kept and the clearer one is marked. Counts the tracklets and camera-seconds looked at."""
    hops = [Hop(target, 0.0, 'start', 0.0)]
    used = {target.key}
    looked, looked_s, watched_s = 0, 0.0, 0.0
    n_cams = len({t.cam for t in tls})
    cur = target
    for _ in range(max_hops):
        nb = neighbours(cam_map, cur.cam)
        pool = [t for t in tls if t.key not in used and t.cam in nb and t.cam != cur.cam
                and nb[t.cam]['gap_p10'] - 5 <= gap(cur, t) <= max(nb[t.cam]['gap_p90'] * 1.5, 30)]
        pool += [t for t in tls if t.key not in used and t.cam == cur.cam and 0 <= gap(cur, t) <= 30]
        pool += [t for t in tls if t.key not in used and t.cam == cur.cam and 30 < gap(cur, t) <= SEAT_S and near_end(cur, t)]
        accept, widened = FOCUS_ACCEPT, False
        # live cost: each next camera is watched for its walk window, the current camera for 30 s
        watched_s += 30 + sum(max(e['gap_p90'] * 1.5, 30) - (e['gap_p10'] - 5) for c, e in nb.items() if c != cur.cam)
        if not pool:
            watched_s += MAX_WALK_S * n_cams
            pool = [t for t in tls if t.key not in used and -OVERLAP_S * 4 <= gap(cur, t) <= MAX_WALK_S]
            accept, widened = WIDE_ACCEPT, True
        looked += len(pool)
        looked_s += sum(t.t1 - t.t0 for t in pool)
        cands = []
        for t in pool:
            s1, c1 = score(cur, t, w)
            s0, c0 = score(target, t, w)
            s_eff, cue = 0.5 * s1 + 0.5 * s0, c1 if s1 >= s0 else c0
            if min(clothes_z(cur, t, w), clothes_z(target, t, w)) < CLOTHES_VETO_Z:
                continue
            if t.cam == cur.cam and near_end(cur, t):
                s_eff, cue = s_eff + SEAT_BONUS, cue + '+place'
            cands.append((s_eff, cue, t))
        top = _pick(cands, accept)
        if top is None:
            break
        hop = Hop(top[2], top[0], top[1] + (' (widened)' if widened else ''), gap(cur, top[2]))
        hops.append(hop)
        used.add(top[2].key)
        twins = [c for c in cands if c[2].key not in used and c[2].cam != top[2].cam and c[0] >= FOCUS_ACCEPT
                 and ((c[2].cam, top[2].cam) in OVERLAPPING or (top[2].cam, c[2].cam) in OVERLAPPING)
                 and min(c[2].t1, top[2].t1) - max(c[2].t0, top[2].t0) > OVERLAP_S]
        for c in twins[:1]:
            hops.append(Hop(c[2], c[0], c[1] + ' (overlap twin)', gap(cur, c[2])))
            used.add(c[2].key)
        cur = max([top[2]] + [c[2] for c in twins[:1]], key=lambda t: t.t1)
    return {'hops': hops, 'looked': looked, 'looked_s': looked_s, 'watched_s': watched_s,
            'span_s': max(h.tl.t1 for h in hops) - target.t0, 'n_cams': n_cams}


def clarity(t: Tl) -> float:
    """How good a view of the person a sighting gives: body height, crop sharpness and the best face."""
    h = t.height
    sharp = max((c[1] for c in t.crops), default=0.0)
    face = max((f.get('px', 0) for f in t.faces), default=0)
    return float(h / 100 + np.log1p(sharp) + face / 40)


def _avg_link(a: list[Tl], b: list[Tl], w: dict) -> float:
    vals = [score(x, y, w)[0] for x in a for y in b]
    return float(np.mean(vals)) if vals else -9.0


def cluster_full(tls: list[Tl], w: dict, accept: float = FULL_ACCEPT) -> list[list[Tl]]:
    """Full view: link every tracklet. Pairs are taken best first; a pair must be mutually best between its two cameras
    and clear `accept`; two identities merge only if they never clash (same camera at once, or two non-overlapping
    cameras at once) and their average-link score clears FULL_AVG (stops chaining). Returns identities."""
    pairs = sorted(mutual_best(candidate_pairs(tls, w, accept)), key=lambda p: -p['score'])
    ident = {t.key: i for i, t in enumerate(tls)}
    members = {i: [t] for i, t in enumerate(tls)}
    for p in pairs:
        ia, ib = ident[p['a'].key], ident[p['b'].key]
        if ia == ib or conflict(members[ia], members[ib]) or _avg_link(members[ia], members[ib], w) < FULL_AVG:
            continue
        if score(max(members[ia], key=clarity), max(members[ib], key=clarity), w)[0] < FULL_CLEAREST:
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


# ---- overlapping chunk files (cam 1 is exported as 30 s chunks every 26 s) ---------------------------------
def _iou(p: np.ndarray, q: np.ndarray) -> float:
    ix = max(0.0, min(p[2], q[2]) - max(p[0], q[0]))
    iy = max(0.0, min(p[3], q[3]) - max(p[1], q[1]))
    inter = ix * iy
    union = (p[2] - p[0]) * (p[3] - p[1]) + (q[2] - q[0]) * (q[3] - q[1]) - inter
    return inter / union if union > 0 else 0.0


def same_in_overlap(a: Tl, b: Tl, dt: float = 0.25, min_iou: float = 0.4) -> bool:
    """Two tracklets from different chunk files of one camera that show the same box at the same moments."""
    ious = []
    for o in b.obs:
        i = int(np.argmin(np.abs(a.obs[:, 0] - o[0])))
        if abs(a.obs[i, 0] - o[0]) <= dt:
            ious.append(_iou(a.obs[i, 2:6], o[2:6]))
    return len(ious) >= 2 and float(np.median(ious)) >= min_iou


def dedupe_chunks(tls: list[Tl]) -> list[Tl]:
    """Merge copies of one person on one camera at the same moments: the overlap of two consecutive chunk files, and
    duplicate tracks the tracker sometimes starts on one person."""
    out: list[Tl] = []
    by_cam: dict[int, list[Tl]] = {}
    for t in tls:
        by_cam.setdefault(t.cam, []).append(t)
    for group in by_cam.values():
        group.sort(key=lambda t: t.t0)
        kept: list[Tl] = []
        for t in group:
            host = next((k for k in kept if min(k.t1, t.t1) - max(k.t0, t.t0) > 0.3 and same_in_overlap(k, t)), None)
            if host is None:
                kept.append(t)
            else:
                merge_into(host, t)
        out.extend(kept)
    return out


# ---- within-camera stitching (track splits) --------------------------------------------------------------
STITCH_GAP_S = 8.0
STITCH_BODY = 0.70


def stitch(tls: list[Tl]) -> list[Tl]:
    """Join fragments of one person on one camera (the tracker splits tracks in groups and occlusions):
    next fragment starts within STITCH_GAP_S of the end, near where it ended, and looks alike."""
    by_cam: dict[int, list[Tl]] = {}
    for t in tls:
        by_cam.setdefault(t.cam, []).append(t)
    out = []
    for group in by_cam.values():
        group.sort(key=lambda t: t.t0)
        alive: list[Tl] = []
        for t in group:
            best, best_s = None, STITCH_BODY
            for a in alive:
                g = t.t0 - a.t1
                if not -1.0 <= g <= STITCH_GAP_S:
                    continue
                end, start = a.obs[-1, 2:6], t.obs[0, 2:6]
                size = max(end[3] - end[1], 1.0)
                dist = np.hypot((end[0] + end[2] - start[0] - start[2]) / 2, (end[1] + end[3] - start[1] - start[3]) / 2)
                if dist > 1.5 * size:
                    continue
                s = body_sim(a, t)
                f = face_sim(a, t)
                if f is not None and f < cues.SAME_PERSON:
                    continue
                if s > best_s:
                    best, best_s = a, s
            if best is None:
                alive.append(t)
                continue
            merge_into(best, t)
        out.extend(alive)
    return out


def merge_into(a: Tl, b: Tl) -> None:
    na, nb = len(a.crops) or 1, len(b.crops) or 1
    body = a.body * na + b.body * nb
    a.body = body / (np.linalg.norm(body) + 1e-9)
    if a.upper is not None and b.upper is not None:
        a.upper = (a.upper * na + b.upper * nb) / (na + nb)
        a.lower = (a.lower * na + b.lower * nb) / (na + nb)
    a.faces = sorted(a.faces + b.faces, key=cues.face_quality, reverse=True)[:6]
    a.crops = sorted(a.crops + b.crops, key=lambda c: -c[1])[:10]
    obs = np.concatenate([a.obs, b.obs])
    a.obs = obs[np.argsort(obs[:, 0], kind='stable')]
    a.t0 = min(a.t0, b.t0)
    a.t1 = max(a.t1, b.t1)
    a.key = a.key + '+' + b.key.split(':')[-1]


# ---- entrance --------------------------------------------------------------------------------------------
def walking_in(t: Tl) -> bool:
    """Service area (cam 1) looks from inside at the turnstile: people coming in walk towards the camera,
    so their box grows and its bottom moves down the picture."""
    if len(t.obs) < 4:
        return False
    n = max(1, len(t.obs) // 4)
    h0 = np.median(t.obs[:n, 5] - t.obs[:n, 3])
    h1 = np.median(t.obs[-n:, 5] - t.obs[-n:, 3])
    y0, y1 = np.median(t.obs[:n, 5]), np.median(t.obs[-n:, 5])
    return h1 > 1.15 * h0 and y1 > y0 + 40
