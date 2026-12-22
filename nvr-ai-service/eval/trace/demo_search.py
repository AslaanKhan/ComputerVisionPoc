"""Search demo over the scanned windows: "find this person" from one crop and "find this object" (class + colour).

  python demo_search.py person --cam 13 --at 10:12:30 [--windows 0]
  python demo_search.py object --cam 16 --at 10:00:55 --cls 27 [--windows 0]
Picks the query from a tracklet (person) or kept object crop (object) nearest the given camera and clock time,
then ranks everything else. Sheets go to trace-sim/sheets/ (local only); numbers to state/search-<kind>.json.
"""
from __future__ import annotations

import argparse
import json
import pickle
from pathlib import Path
import time
from datetime import datetime

import link
import search
from sheets import sheet

SIM = link.SIM
ALIGN = json.loads((SIM / 'state' / 'align.json').read_text()) if (SIM / 'state' / 'align.json').exists() else {}


def at_clock(day_t: float, hhmmss: str) -> float:
    d = datetime.fromtimestamp(day_t)
    h, m, s = (int(x) for x in hhmmss.split(':'))
    return d.replace(hour=h, minute=m, second=s, microsecond=0).timestamp()


def load(windows: set[int]) -> tuple[list[link.Tl], list[dict]]:
    tls, scans = [], []
    for p in sorted((SIM / 'tracks').glob('*-full.pkl')):
        res = pickle.loads(p.read_bytes())
        if res.get('window') not in windows:
            continue
        tls.extend(link.load([p], {Path(res['file']).stem: link.late_shift(res, ALIGN)}))
        scans.append({'cam': res['cam'], 'tracks': res['tracks'], 'objects': res['objects']})
    return tls, scans


def person(args, tls: list[link.Tl]) -> dict:
    from reid import BodyReID  # noqa: PLC0415  (GPU model, only for this mode)
    import cues  # noqa: PLC0415
    tls = link.stitch(link.dedupe_chunks(tls))
    w = link.calibrate(tls)
    when = at_clock(tls[0].t0, args.at)
    # the shortest tracklet on screen at that moment (long ones are usually people sitting all along)
    src = min((t for t in tls if t.cam == args.cam),
              key=lambda t: (0, t.t1 - t.t0) if t.t0 <= when <= t.t1 else (1, min(abs(t.t0 - when), abs(t.t1 - when))))
    crop = max(src.crops, key=lambda c: c[1])[2]
    t0 = time.perf_counter()
    q = search.person_query(crop, BodyReID(), cues.Faces(), args.cam, when)
    q.key = src.key   # the source tracklet itself is left out of the results
    feat_s = time.perf_counter() - t0
    hits, rank_s = search.find_person(q, tls, w, top=args.top)
    rows = [(f'QUERY cam {src.cam} {datetime.fromtimestamp(src.t0):%H:%M:%S}', [crop])]
    out = []
    for i, (s, cue, t) in enumerate(hits):
        rows.append((f'#{i + 1} cam {t.cam} {datetime.fromtimestamp(t.t0):%H:%M:%S}-{datetime.fromtimestamp(t.t1):%H:%M:%S}\n'
                     f'score {s:.1f} cue {cue}', [c[2] for c in sorted(t.crops, key=lambda c: -c[1])[:3]]))
        out.append({'rank': i + 1, 'cam': t.cam, 'from': f'{datetime.fromtimestamp(t.t0):%H:%M:%S}',
                    'to': f'{datetime.fromtimestamp(t.t1):%H:%M:%S}', 'score': round(s, 2), 'cue': cue, 'key': t.key})
    dest = sheet(rows, SIM / 'sheets' / f'search-person-{args.cam}-{args.at.replace(":", "")}.jpg', 'Find this person (visual check needed)')
    return {'query': src.key, 'searched_tracklets': len(tls), 'query_features_s': round(feat_s, 3),
            'rank_s': round(rank_s, 4), 'hits': out, 'sheet': str(dest)}


def objects(args, scans: list[dict]) -> dict:
    t0 = time.perf_counter()
    index = search.object_index(scans)
    index_s = time.perf_counter() - t0
    when = at_clock(min(o['t'] for o in index), args.at)
    pool = [o for o in index if o['cam'] == args.cam and o['cls'] == args.cls]
    q = min(pool, key=lambda o: abs(o['t'] - when))
    hits, rank_s = search.find_object(q['hist'], args.cls, [o for o in index if o is not q], top=args.top)
    rows = [(f'QUERY cls {args.cls} cam {q["cam"]} {datetime.fromtimestamp(q["t"]):%H:%M:%S}', [q['crop']])]
    out = []
    for i, (s, o) in enumerate(hits):
        rows.append((f'#{i + 1} cam {o["cam"]} {datetime.fromtimestamp(o["t"]):%H:%M:%S}\ncolour {s:.2f} carrier {o["carrier"]}', [o['crop']]))
        out.append({'rank': i + 1, 'cam': o['cam'], 'at': f'{datetime.fromtimestamp(o["t"]):%H:%M:%S}', 'colour_sim': round(s, 3),
                    'carried': o['carrier'] is not None})
    counts: dict[int, int] = {}
    for o in index:
        counts[o['cls']] = counts.get(o['cls'], 0) + 1
    dest = sheet(rows, SIM / 'sheets' / f'search-object-{args.cls}-{args.cam}-{args.at.replace(":", "")}.jpg',
                 'Find this object (visual check needed)')
    return {'indexed_object_crops': len(index), 'by_class': counts, 'index_s': round(index_s, 3), 'rank_s': round(rank_s, 4),
            'hits': out, 'sheet': str(dest)}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('kind', choices=['person', 'object'])
    ap.add_argument('--cam', type=int, required=True)
    ap.add_argument('--at', required=True)
    ap.add_argument('--cls', type=int, default=27)
    ap.add_argument('--windows', default='0')
    ap.add_argument('--top', type=int, default=12)
    args = ap.parse_args()
    t0 = time.perf_counter()
    tls, scans = load({int(x) for x in args.windows.split(',')})
    load_s = time.perf_counter() - t0
    res = person(args, tls) if args.kind == 'person' else objects(args, scans)
    res['load_s'] = round(load_s, 1)
    res['args'] = vars(args)
    name = f'search-{args.kind}-{args.cam}-{args.at.replace(":", "")}.json'
    (SIM / 'state' / name).write_text(json.dumps(res, indent=1), encoding='utf-8')
    print(json.dumps({k: v for k, v in res.items() if k != 'hits'}, indent=1))
    for h in res['hits']:
        print(h)


if __name__ == '__main__':
    main()
