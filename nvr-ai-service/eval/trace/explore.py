"""Quick look at cross-camera link evidence: per camera pair, how many mutually-best confident pairs and their gaps."""
from __future__ import annotations

import sys
import json
import pickle
from pathlib import Path

import numpy as np

import link

SIM = link.SIM
ALIGN = json.loads((SIM / 'state' / 'align.json').read_text()) if (SIM / 'state' / 'align.json').exists() else {}


def load_window(win: int, level: str = 'full') -> list[link.Tl]:
    tls = []
    for p in sorted((SIM / 'tracks').glob(f'*-{level}.pkl')):
        res = pickle.loads(p.read_bytes())
        if res.get('window') != win:
            continue
        part = link.load([p], {Path(res['file']).stem: link.late_shift(res, ALIGN)})
        tls.extend(part)
    return tls


if __name__ == '__main__':
    win = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    thr = float(sys.argv[2]) if len(sys.argv) > 2 else 6.0
    raw = load_window(win)
    tls = link.stitch(link.dedupe_chunks(raw))
    w = link.calibrate(tls)
    print('tracklets', len(raw), 'stitched', len(tls))
    print('norms', {f'{k[0]}-{k[1]}': tuple(round(x, 3) for x in v) for k, v in w['norm'].items()})
    pairs = link.candidate_pairs(tls, w, -99)
    sc = np.array([p['score'] for p in pairs])
    print('pair scores pct 50/90/99/99.9', np.percentile(sc, [50, 90, 99, 99.9]).round(2), len(sc))
    mb = link.mutual_best([p for p in pairs if p['score'] >= thr])
    by = {}
    for p in mb:
        by.setdefault((p['a'].cam, p['b'].cam), []).append(p)
    for k, v in sorted(by.items(), key=lambda kv: -len(kv[1])):
        g = np.array([p['gap'] for p in v])
        print(k, len(v), 'gaps', np.round(np.sort(g)[:12], 1), 'cues', sorted({p['cue'] for p in v}))
