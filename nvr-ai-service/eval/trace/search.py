"""Search the scanned windows: "find this person" from one crop, and "find this object" (class + colour).

Person: the query crop's OSNet feature and clothes colours (and its face, if one is found) are compared with
every tracklet; ranked by the same per-camera-pair z-score as the linker. Object: the kept object crops of one
COCO class ranked by colour-histogram similarity to a query crop, with the person carrying it when a person box
overlaps the object.
"""
from __future__ import annotations

import time

import numpy as np

import cues
import link


def person_query(crop_rgb: np.ndarray, reid, faces: cues.Faces | None, cam: int, t: float) -> link.Tl:
    body = reid([crop_rgb])[0]
    up, low = cues.clothes(crop_rgb)
    flist = []
    if faces is not None:
        h, w = crop_rgb.shape[:2]
        f = faces.in_person(crop_rgb, [0, 0, w, h])
        if f:
            flist = [f]
    obs = np.array([[t, 0, 0, 0, crop_rgb.shape[1], crop_rgb.shape[0], 1.0]])
    return link.Tl('query', cam, t, t, body, up, low, flist, obs, [(t, 1.0, crop_rgb)])


def find_person(query: link.Tl, tls: list[link.Tl], w: dict, top: int = 15) -> tuple[list[tuple[float, str, link.Tl]], float]:
    t0 = time.perf_counter()
    scored = []
    for t in tls:
        if t.key == query.key:
            continue
        s, cue = link.score(query, t, w)
        scored.append((s, cue, t))
    scored.sort(key=lambda x: -x[0])
    return scored[:top], time.perf_counter() - t0


def object_index(scans: list[dict]) -> list[dict]:
    """Object sightings with crops, each tagged with the overlapping person track (if any) on that frame."""
    out = []
    for res in scans:
        person_at: dict[int, list] = {}
        for tr in res['tracks']:
            for row in tr['obs']:
                person_at.setdefault(int(row[1]), []).append((tr['tid'], row[2:6]))
        for o in res['objects']:
            if 'crop' not in o:
                continue
            carrier = None
            ob = np.array(o['box'])
            for tid, pb in person_at.get(o['fi'], []):
                ix = max(0, min(ob[2], pb[2]) - max(ob[0], pb[0])) * max(0, min(ob[3], pb[3]) - max(ob[1], pb[1]))
                if ix > 0.5 * (ob[2] - ob[0]) * (ob[3] - ob[1]):
                    carrier = tid
                    break
            out.append({**o, 'cam': res['cam'], 'carrier': carrier})
    return out


def find_object(query_hist: np.ndarray, cls: int, index: list[dict], top: int = 15, carried_only: bool = False):
    t0 = time.perf_counter()
    hits = [(cues.hist_sim(query_hist, o['hist']), o) for o in index
            if o['cls'] == cls and (o['carrier'] is not None or not carried_only)]
    hits.sort(key=lambda x: -x[0])
    return hits[:top], time.perf_counter() - t0
