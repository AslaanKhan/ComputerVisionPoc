"""Step 4: score every prediction file against the pseudo ground truth (and the human-checked subset, if any).

Usage: .venv\\Scripts\\python.exe evaluate.py [--truth pseudo|human] [--split all|test] [--match <substring>]
Writes results/accuracy-<truth>-<split>.json and prints a table. Numbers against 'pseudo' truth measure
agreement with the teacher ensemble, not true accuracy.
"""
from __future__ import annotations

import argparse
from pathlib import Path

from common import PREDS, RESULTS, REVIEW, TESTSET_EVAL, H, W, frame_index, load_json, save_json
import numpy as np

from metrics import evaluate, iou_matrix

SKIP = ('-smoke', 'teacher')


def human_truth() -> dict:
    """Frames a person saved in mark.html: 'person' boxes are truth, leftover 'person?' boxes are ignored."""
    out = {}
    for p in sorted(REVIEW.glob('*.json')):
        note = load_json(p)
        if 'markedAt' not in note:
            continue
        box = lambda m: [m['x'] * W, m['y'] * H, (m['x'] + m['w']) * W, (m['y'] + m['h']) * H]
        out[p.stem] = {'boxes': [box(m) for m in note['marks'] if m['label'] == 'person'],
                       'ignore': [box(m) for m in note['marks'] if m['label'] == 'person?']}
    return out


def merged(v: dict) -> list:
    """A tile run: whole-frame and tile boxes together, overlapping ones (IoU >= 0.6) kept once (highest score)."""
    b = np.asarray(v['whole'] + v['tiles'], float).reshape(-1, 5)
    b = b[np.argsort(-b[:, 4])]
    keep = []
    for i in range(len(b)):
        if not keep or iou_matrix(b[i:i + 1], b[keep]).max() < 0.6:
            keep.append(i)
    return b[keep].tolist()


def flat(frames: dict) -> dict:
    """Tile runs store {'whole', 'tiles'}: score whole frame + tiles together, as a tiled scan would see it."""
    return {n: (merged(v) if isinstance(v, dict) else v) for n, v in frames.items()}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--truth', default='pseudo', choices=['pseudo', 'human'])
    ap.add_argument('--split', default='all', choices=['all', 'test'])
    ap.add_argument('--match', default='')
    ap.add_argument('--files', nargs='*')
    args = ap.parse_args()
    truth = load_json(TESTSET_EVAL / 'truth-pseudo.json')['frames'] if args.truth == 'pseudo' else human_truth()
    names = [f['name'] for f in frame_index() if f['name'] in truth and (args.split == 'all' or f['split'] == 'test')]
    if not names:
        raise SystemExit('no frames to score')
    files = [PREDS / f for f in args.files] if args.files else sorted(PREDS.glob('*.json'))
    rows = {}
    for p in files:
        if any(s in p.name for s in SKIP) or args.match not in p.name:
            continue
        d = load_json(p)
        preds = flat(d['frames'])
        if not all(n in preds for n in names):
            continue
        r = evaluate(preds, truth, names)
        r['ms_with_pre_post'] = d.get('mean_ms_with_pre_post')
        rows[p.stem] = r
        print(f"{p.stem:48s} AP50 {r['AP50']:.3f} AP {r['AP50_95']:.3f} R {r['recall']} small {r['recall_small']} "
              f"crowd {r['recall_crowd']} fp/empty {r['fp_per_empty_frame']} merge {r['merge_rate']} @ {r['threshold']}")
    RESULTS.mkdir(exist_ok=True)
    save_json(RESULTS / f'accuracy-{args.truth}-{args.split}{"-" + args.match if args.match else ""}.json',
              {'truth': args.truth, 'split': args.split, 'frames': len(names), 'models': rows})


if __name__ == '__main__':
    main()
