"""Across the day by face at the entrance: people pass the Service-area turnstile again after lunch and in the evening
(both ways), with faces of about 100 px. Match every morning entrance face to the later Service-area faces.

  python entrance_day.py
Prints pairs and writes a contact sheet (local) for a visual check, numbers to state/entrance-day.json.
"""
from __future__ import annotations

import json
from datetime import datetime

import analyze
import link
from sheets import sheet

SIM = link.SIM
SURE = link.FACE_SURE


def best_face(t: link.Tl, other: link.Tl) -> float:
    fa, fb = link.usable_faces(t), link.usable_faces(other)
    return max((float(x['feat'] @ y['feat']) for x in fa for y in fb), default=-1.0)


def main() -> None:
    tls = link.stitch(link.dedupe_chunks(analyze.load_all({0, 1, 2})))
    morning = [t for t in tls if t.cam == 1 and t.window == 0 and link.walking_in(t) and link.usable_faces(t)]
    later = [t for t in tls if t.cam == 1 and t.window > 0 and link.usable_faces(t)]
    rows, out = [], []
    for m in sorted(morning, key=lambda t: t.t0):
        scored = sorted(((best_face(m, t), t) for t in later), key=lambda x: -x[0])
        best = [(s, t) for s, t in scored[:3]]
        # one person can pass several times; the runner-up from a different time block tells how clear the best is
        out.append({'morning': f'{datetime.fromtimestamp(m.t0):%H:%M:%S}',
                    'best': [{'at': f'{datetime.fromtimestamp(t.t0):%H:%M:%S}', 'window': t.window, 'face': round(s, 3)}
                             for s, t in best]})
        if best and best[0][0] >= link.cues.SAME_PERSON:
            s, t = best[0]
            rows.append((f'{datetime.fromtimestamp(m.t0):%H:%M:%S} -> {datetime.fromtimestamp(t.t0):%H:%M:%S}\nface {s:.2f}',
                         [analyze.face_crop(m), analyze.face_crop(t)] + analyze.best_crops(m, 1) + analyze.best_crops(t, 1)))
    rows = [(lab, [p for p in pics if p is not None]) for lab, pics in rows]
    dest = sheet(rows, SIM / 'sheets' / 'check-entrance-day.jpg', 'Morning entrance face -> best later Service-area face')
    res = {'morning_with_face': len(morning), 'later_with_face': len(later),
           'best_over_0363': sum(1 for o in out if o['best'] and o['best'][0]['face'] >= link.cues.SAME_PERSON),
           'best_over_sure': sum(1 for o in out if o['best'] and o['best'][0]['face'] >= SURE), 'pairs': out, 'sheet': str(dest)}
    (SIM / 'state' / 'entrance-day.json').write_text(json.dumps(res, indent=1), encoding='utf-8')
    print({k: v for k, v in res.items() if k != 'pairs'})
    for o in out:
        print(o['morning'], o['best'])


if __name__ == '__main__':
    main()
