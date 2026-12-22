"""Phase 2 analysis over the scanned tracklets: calibration, camera map, entrance gallery, traces, sheets.

  python analyze.py [--windows 0,1,2] [--people 6] [--seed 21]
Pictures (contact sheets) go to nvr-lab-testset/trace-sim/sheets/; numbers to trace-sim/state/analysis.json.
"""
from __future__ import annotations

import argparse
import json
import random
from datetime import datetime
from pathlib import Path

import numpy as np

import cues
import link
from sheets import sheet

SIM = link.SIM
NAMES = {1: 'Service area', 2: 'Outside Sales Cabin', 4: 'Pentry Area', 8: 'Accounts', 13: 'Conf Room Outside 13',
         15: 'Outside Washroom', 16: 'Office Entry', 17: 'Lift Area', 18: 'Open bay (cam 18)', 20: 'HR', 22: 'Conf Room Outside 22'}


def clock(t: float) -> str:
    return datetime.fromtimestamp(t).strftime('%H:%M:%S')


def load_all(windows: set[int]) -> list[link.Tl]:
    align = json.loads((SIM / 'state' / 'align.json').read_text()) if (SIM / 'state' / 'align.json').exists() else {}
    tls = []
    import pickle
    for p in sorted((SIM / 'tracks').glob('*-full.pkl')):
        res = pickle.loads(p.read_bytes())
        win = res.get('window')
        if win not in windows:
            continue
        part = link.load_res(res, link.late_shift(res, align))
        del res
        for t in part:
            t.window = win
        tls.extend(part)
    return tls


def pair_stats(tls: list[link.Tl], w: dict) -> dict:
    neg = link.negatives(tls)
    nb = np.array([link.body_sim(a, b) for a, b in neg]) if neg else np.zeros(0)
    nf = [link.face_sim(a, b) for a, b in neg]
    nf = np.array([f for f in nf if f is not None])
    return {'impostor_pairs': len(neg), 'impostor_body_p50': float(np.median(nb)) if len(nb) else None,
            'impostor_body_p99': float(np.percentile(nb, 99)) if len(nb) else None,
            'impostor_face_n': int(len(nf)), 'impostor_face_p99': float(np.percentile(nf, 99)) if len(nf) else None,
            'impostor_face_over_0363': float((nf > cues.SAME_PERSON).mean()) if len(nf) else None,
            'norm': {f'{k[0]}-{k[1]}': [round(x, 3) for x in v] for k, v in w['norm'].items()}, 'pairs': w['pairs']}


def entrance(tls: list[link.Tl]) -> list[link.Tl]:
    return [t for t in tls if t.cam == 1 and link.walking_in(t)]


def face_crop(t: link.Tl):
    if not t.faces:
        return None
    a = t.faces[0]['aligned_bgr']
    return a[:, :, ::-1].copy()


def best_crops(t: link.Tl, n: int = 3) -> list[np.ndarray]:
    return [c[2] for c in sorted(t.crops, key=lambda c: -c[1])[:n]]


def trace_rows(hops: list, mode: str) -> tuple[list[dict], list[tuple[str, list[np.ndarray]]]]:
    rows, pics = [], []
    for i, h in enumerate(hops):
        t = h.tl
        f = link.face_sim(hops[0].tl, t) if i else None
        rows.append({'cam': t.cam, 'camera': NAMES.get(t.cam, str(t.cam)), 'from': clock(t.t0), 'to': clock(t.t1),
                     'score': round(h.score, 2), 'cue': h.cue, 'gap_s': round(h.gap, 1),
                     'face_vs_start': None if f is None else round(f, 3), 'key': t.key})
        label = (f"{i}. {NAMES.get(t.cam, t.cam)}\n{clock(t.t0)}-{clock(t.t1)}\n"
                 f"{mode} score {h.score:.1f} cue {h.cue}\n" + ('' if f is None else f'face vs start {f:.2f}'))
        crops = best_crops(t, 3)
        fc = face_crop(t)
        pics.append((label, crops + ([fc] if fc is not None else [])))
    return rows, pics


REFIND_ACCEPT = 3.5


def refind_later(member: list[link.Tl], tls: list[link.Tl], idents: list, ident_of: dict, w: dict,
                 window: int, n: int) -> list[dict]:
    """Through the day: the windows are hours apart, so there is no walk timing. Search each later window with the
    identity's clearest sightings (best of 4) and show the top hits and the top hit's Full-view identity."""
    reps = sorted(member, key=link.clarity, reverse=True)[:4]
    out = []
    for win in sorted({t.window for t in tls if t.window > window}):
        pool = [t for t in tls if t.window == win]
        scored = sorted(((max(link.score(r, t, w)[0] for r in reps), t) for t in pool), key=lambda x: -x[0])[:5]
        if not scored:
            continue
        top = scored[0][1]
        same = idents[ident_of[top.key]]
        rows = [(f'W{win} #{i + 1} {NAMES.get(t.cam, t.cam)}\n{clock(t.t0)}-{clock(t.t1)}\nscore {s:.1f}',
                 best_crops(t, 3) + ([face_crop(t)] if face_crop(t) is not None else [])) for i, (s, t) in enumerate(scored)]
        rows += [(f'top hit identity: {NAMES.get(t.cam, t.cam)}\n{clock(t.t0)}-{clock(t.t1)}', best_crops(t, 2)) for t in same if t is not top]
        ref = [('QUERY (clearest views)', [c for r in reps[:2] for c in best_crops(r, 1)])]
        sheet(ref + rows, SIM / 'sheets' / f'trace-P{n}-later-w{win}.jpg', f'P{n} later in the day, W{win} (visual check needed)')
        out.append({'window': win, 'accepted': scored[0][0] >= REFIND_ACCEPT,
                    'hits': [{'cam': t.cam, 'from': clock(t.t0), 'to': clock(t.t1), 'score': round(s, 2)} for s, t in scored],
                    'identity': [{'cam': t.cam, 'from': clock(t.t0), 'to': clock(t.t1)} for t in same]})
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--windows', default='0,1,2')
    ap.add_argument('--people', type=int, default=6)
    ap.add_argument('--seed', type=int, default=21)
    ap.add_argument('--accept', type=float, default=3.5)
    ap.add_argument('--sure', type=float, default=3.0)
    ap.add_argument('--pick-window', type=int, default=0)
    args = ap.parse_args()
    windows = {int(x) for x in args.windows.split(',')}
    raw = load_all(windows)
    tls = link.stitch(link.dedupe_chunks(raw))
    w = link.calibrate(tls)
    stats = pair_stats(tls, w)
    pairs = link.candidate_pairs(tls, w, -99.0)
    cam_map = link.learn_map(pairs, sure=args.sure)
    link.OVERLAPPING.update({tuple(int(x) for x in k.split('-')) for k, e in cam_map.items() if e['kind'] == 'overlap'})
    ent = [t for t in entrance(tls) if t.window == args.pick_window]
    with_face = [t for t in ent if t.faces]
    rng = random.Random(args.seed)
    picks = rng.sample(with_face, min(args.people, len(with_face)))
    out = {'tracklets_raw': len(raw), 'tracklets_stitched': len(tls), 'per_cam': {}, 'stats': stats, 'map': cam_map,
           'overlapping': sorted(link.OVERLAPPING), 'entrance': len(ent), 'entrance_with_face': len(with_face), 'traces': []}
    for t in tls:
        out['per_cam'][t.cam] = out['per_cam'].get(t.cam, 0) + 1
    idents = link.cluster_full(tls, w, args.accept)
    ident_of = {t.key: i for i, m in enumerate(idents) for t in m}
    multi = [m for m in idents if len({t.cam for t in m}) > 1]
    out['full_identities'] = {'total': len(idents), 'multi_camera': len(multi),
                              'size_hist': {str(k): sum(1 for m in idents if len(m) == k) for k in range(1, 8)},
                              'largest': max(len(m) for m in idents)}
    for n, target in enumerate(picks, 1):
        ft = link.focus_trace(target, tls, cam_map, w)
        rows, pics = trace_rows([ft['hops'][0]] + sorted(ft['hops'][1:], key=lambda h: h.tl.t0), 'focus')
        member = idents[ident_of[target.key]]
        full_hops = [link.Hop(t, 0.0 if t is target else link.score(target, t, w)[0],
                              'start' if t is target else link.score(target, t, w)[1], link.gap(target, t)) for t in member]
        frows, fpics = trace_rows(sorted(full_hops, key=lambda h: h.tl.t0), 'full')
        sheet(pics, SIM / 'sheets' / f'trace-P{n}-focus.jpg', f'P{n} Focus trace (visual check needed)')
        sheet(fpics, SIM / 'sheets' / f'trace-P{n}-full.jpg', f'P{n} Full-view identity (visual check needed)')
        later = refind_later(member, tls, idents, ident_of, w, args.pick_window, n)
        out['traces'].append({'person': f'P{n}', 'start': target.key, 'start_time': clock(target.t0), 'later': later,
                              'focus': rows, 'focus_looked': ft['looked'], 'focus_looked_s': round(ft['looked_s']),
                              'focus_watched_cam_s': round(ft['watched_s']), 'full_view_cam_s': round(ft['span_s'] * ft['n_cams']),
                              'full': frows})
    (SIM / 'state' / 'analysis.json').write_text(json.dumps(out, indent=1, default=str), encoding='utf-8')
    print(json.dumps({k: v for k, v in out.items() if k not in ('traces', 'map', 'stats')}, default=str))
    for tr in out['traces']:
        print(tr['person'], tr['start_time'], 'focus', [(r['cam'], r['from'], r['cue']) for r in tr['focus']],
              'full', [(r['cam'], r['from']) for r in tr['full']])


if __name__ == '__main__':
    main()
