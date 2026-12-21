"""TensorRT (fp32 / fp16) against ONNX Runtime on the processor (fp32), on the same frames: are the boxes the same?

For every confident CPU box (score >= 0.3) the best-overlapping TensorRT box: mean and worst IoU, how many CPU
boxes have no TensorRT box at IoU >= 0.9, and the largest score change.
Usage: .venv\\Scripts\\python.exe parity.py   (pairs every *-cpu-parity.json with the matching TRT files)
"""
from __future__ import annotations

import numpy as np

from common import PREDS, RESULTS, load_json, save_json
from metrics import iou_matrix

CONF = 0.3


def compare(ref: dict, other: dict) -> dict:
    ious, lost, dscore = [], 0, 0.0
    for n, rb in ref.items():
        r = np.asarray(rb, float).reshape(-1, 5)
        r = r[r[:, 4] >= CONF]
        o = np.asarray(other[n], float).reshape(-1, 5)
        if not len(r):
            continue
        if not len(o):
            lost += len(r); ious += [0.0] * len(r)
            continue
        m = iou_matrix(r, o)
        best = m.argmax(axis=1)
        ious += m.max(axis=1).tolist()
        lost += int((m.max(axis=1) < 0.9).sum())
        dscore = max(dscore, float(np.abs(r[:, 4] - o[best, 4]).max()))
    a = np.array(ious) if ious else np.array([1.0])
    return {'boxes': len(ious), 'mean_iou': round(float(a.mean()), 5), 'min_iou': round(float(a.min()), 5),
            'boxes_moved': lost, 'max_score_change': round(dscore, 4)}


def main() -> None:
    out = {}
    for ref in sorted(PREDS.glob('*-cpu-parity.json')):
        key = ref.name.replace('-cpu-parity.json', '')
        rf = load_json(ref)['frames']
        for other in sorted(PREDS.glob(f'{key}-trt*.json')):
            of = load_json(other)['frames']
            if not all(n in of for n in rf):
                continue
            res = compare(rf, of)
            out[other.stem] = res
            print(f'{other.stem:50s} {res}')
    RESULTS.mkdir(exist_ok=True)
    save_json(RESULTS / 'parity.json', out)


if __name__ == '__main__':
    main()
