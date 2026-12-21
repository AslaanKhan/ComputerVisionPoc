"""RF-DETR Nano exports with a dynamic batch dimension, for the AI service (several cameras in one run).

fetch_models.py exported batch-1 graphs for the evaluation; the service wants one graph that takes 1..8 frames
(it still builds one TensorRT engine per batch size it keeps). Same checkpoint, same resolution, CPU only.
Each export is checked against the evaluation's batch-1 export on real frames: the strongest guesses must match.

    .venv\\Scripts\\python.exe export_rfdetr_batch.py [--sizes 640,960]

Writes exports/rfdetr-n-<size>-dyn.onnx (git-ignored). Copy to ../models/rfdetr_n_<size>.onnx for the service
(setup.ps1 -RfdetrFrom does that and checks the pinned sha256).
"""
from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import sys
from pathlib import Path

from common import EXPORTS, WEIGHTS

os.environ.setdefault('ROBOFLOW_TELEMETRY_DISABLED', '1')
os.environ.setdefault('RF_DETR_TELEMETRY', '0')
CHECKPOINT = Path.home() / '.cache' / 'roboflow' / 'models' / 'rf-detr-nano.pth'


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def export(size: int) -> Path:
    import rfdetr
    dest = EXPORTS / f'rfdetr-n-{size}-dyn.onnx'
    if dest.exists():
        return dest
    if not CHECKPOINT.is_file():
        sys.exit(f'{CHECKPOINT} is missing: run fetch_models.py --only rfdetr first')
    outdir = WEIGHTS / 'rfdetr' / f'export-rfdetr-n-{size}-dyn'
    model = rfdetr.RFDETRNano(resolution=size, pretrain_weights=str(CHECKPOINT))
    model.export(output_dir=str(outdir), dynamic_batch=True, batch_size=1, verbose=False)
    shutil.copy(next(outdir.glob('*.onnx')), dest)
    return dest


def check(size: int, dyn: Path) -> None:
    """The dynamic graph at batch 3 against the evaluation's batch-1 graph on three real frames, picture by picture.
    The 300 guesses come from a top-k over proposals, so near-equal ones may swap places: each of the reference's
    30 strongest guesses is matched to the best-overlapping guess of the same kind."""
    import numpy as np
    import onnxruntime as ort
    from PIL import Image
    from common import FRAMES
    mean, std = np.array([0.485, 0.456, 0.406], np.float32), np.array([0.229, 0.224, 0.225], np.float32)
    names = sorted(FRAMES.glob('*.jpg'))[::150][:3]
    x = np.stack([((np.asarray(Image.open(n).convert('RGB').resize((size, size), Image.BILINEAR), np.float32) / 255
                    - mean) / std).transpose(2, 0, 1) for n in names]).astype(np.float32)
    ref = ort.InferenceSession(str(EXPORTS / f'rfdetr-n-{size}.onnx'), providers=['CPUExecutionProvider'])
    new = ort.InferenceSession(str(dyn), providers=['CPUExecutionProvider'])
    print(size, [(i.name, i.shape) for i in new.get_inputs()], [(o.name, o.shape) for o in new.get_outputs()])
    got_boxes, got_logits = new.run(None, {'input': x})
    for i in range(len(names)):
        want_boxes, want_logits = (o[0] for o in ref.run(None, {'input': x[i:i + 1]}))
        sa, ca = want_logits.max(1), want_logits.argmax(1)
        sb, cb = got_logits[i].max(1), got_logits[i].argmax(1)
        ious, diffs, sure = [], [], []
        for q in np.argsort(-sa)[:30]:
            cand = np.where(cb == ca[q])[0]
            ov = iou(want_boxes[q][None], got_boxes[i][cand]) if len(cand) else np.zeros(1)
            change = abs(sigmoid(sa[q]) - sigmoid(sb[cand[ov.argmax()]])) if len(cand) else 1.0
            ious.append(float(ov.max()))
            diffs.append(float(change))
            if sigmoid(sa[q]) >= 0.3:
                sure.append((float(ov.max()), float(change)))
        print(f'  frame {i}: top-30 mean IoU {np.mean(ious):.5f}, min {min(ious):.5f}, max score change {max(diffs):.4f}; '
              f'{len(sure)} guesses >= 0.3: min IoU {min((s[0] for s in sure), default=1):.5f}, '
              f'max score change {max((s[1] for s in sure), default=0):.4f}')
        # Weak guesses (score < 0.3) may differ a little: the batched CPU kernels round differently.
        assert np.mean(ious) > 0.99 and all(o >= 0.99 and c <= 0.01 for o, c in sure), (size, i)


def sigmoid(v):
    import numpy as np
    return 1 / (1 + np.exp(-v))


def iou(a, b):
    """Boxes as centre x, centre y, width, height."""
    import numpy as np
    a1, a2 = a[..., :2] - a[..., 2:] / 2, a[..., :2] + a[..., 2:] / 2
    b1, b2 = b[..., :2] - b[..., 2:] / 2, b[..., :2] + b[..., 2:] / 2
    inter = np.clip(np.minimum(a2, b2) - np.maximum(a1, b1), 0, None).prod(-1)
    return inter / (a[..., 2:].prod(-1) + b[..., 2:].prod(-1) - inter + 1e-9)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--sizes', default='640,960')
    args = ap.parse_args()
    for size in (int(s) for s in args.sizes.split(',')):
        dyn = export(size)
        check(size, dyn)
        print(f'{dyn.name}: {dyn.stat().st_size} bytes, sha256 {sha256(dyn)}')


if __name__ == '__main__':
    main()
