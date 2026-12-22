"""For each entrance sighting (cam 1, walking in): the best candidates on the next cameras a few seconds later.
Used to check by eye whether the right person is there and how it scores."""
from __future__ import annotations

import sys
from datetime import datetime

import link
from explore import load_window
from sheets import sheet

NEXT = {16: (0.0, 20.0), 18: (0.0, 25.0)}


def best(t: link.Tl, n: int = 2):
    return [c[2] for c in sorted(t.crops, key=lambda c: -c[1])[:n]]


if __name__ == '__main__':
    win = int(sys.argv[1])
    tls = link.stitch(link.dedupe_chunks(load_window(win)))
    w = link.calibrate(tls)
    ent = sorted([t for t in tls if t.cam == 1 and link.walking_in(t)], key=lambda t: t.t0)
    rows = []
    for i, e in enumerate(ent):
        cands = [t for t in tls if t.cam in NEXT and NEXT[t.cam][0] <= link.gap(e, t) <= NEXT[t.cam][1]]
        scored = sorted(((link.score(e, t, w)[0], t) for t in cands), key=lambda x: -x[0])[:3]
        pics = best(e, 2)
        lines = []
        for s, t in scored:
            pics += best(t, 1)
            lines.append(f'{t.cam}@{link.gap(e, t):.0f}s {s:.1f} b{link.body_sim(e, t):.2f}')
        print(i, datetime.fromtimestamp(e.t0).strftime('%H:%M:%S'), len(cands), lines)
        rows.append((f"E{i} {datetime.fromtimestamp(e.t0):%H:%M:%S}\n" + '\n'.join(lines), pics))
    print(sheet(rows, link.SIM / 'sheets' / f'check-entry-next-w{win}.jpg', f'W{win} entrance -> next camera candidates'))
