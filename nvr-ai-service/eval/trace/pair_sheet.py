"""Contact sheet of the top mutually-best cross-camera pairs, for a visual check."""
from __future__ import annotations

import sys
from datetime import datetime

import link
from explore import load_window
from sheets import sheet


def best(t: link.Tl, n: int = 2):
    return [c[2] for c in sorted(t.crops, key=lambda c: -c[1])[:n]]


if __name__ == '__main__':
    win, thr, top = int(sys.argv[1]), float(sys.argv[2]), int(sys.argv[3])
    tls = link.stitch(load_window(win))
    w = link.calibrate(tls)
    pairs = link.mutual_best([p for p in link.candidate_pairs(tls, w, -99) if p['score'] >= thr])
    pairs.sort(key=lambda p: -p['score'])
    rows = []
    for i, p in enumerate(pairs[:top]):
        a, b = p['a'], p['b']
        f = link.face_sim(a, b)
        label = (f"#{i} cam {a.cam} -> {b.cam}\n{datetime.fromtimestamp(a.t0):%H:%M:%S} / {datetime.fromtimestamp(b.t0):%H:%M:%S}\n"
                 f"gap {p['gap']:.1f}s score {p['score']:.1f}\nbody {link.body_sim(a, b):.2f} clothes {link.clothes_sim(a, b):.2f}"
                 + ('' if f is None else f' face {f:.2f}'))
        rows.append((label, best(a) + best(b)))
    print(sheet(rows, link.SIM / 'sheets' / f'check-pairs-w{win}.jpg', f'W{win} top pairs (left 2 = first camera)'))
