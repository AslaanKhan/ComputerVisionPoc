"""Fine-tune on our own frames with teacher pseudo-labels (train split), then export to ONNX for scoring.

NOT RUN on this PC (the user chose to train later on a 96 GB card; see investigation/model-eval.md §7).
PILOT DATA ONLY as it stands: ~300 frames from one late morning, pseudo-labels not checked by a person. Run folders (they hold
pictures) go to nvr-lab-testset/eval/runs; Ultralytics plots are off. Score afterwards with run_onnx.py +
evaluate.py --split test (the held-out last ~30 % of each camera's time).

Usage: .venv\\Scripts\\python.exe train_pilot.py yolo --base yolo11s --epochs 20 --imgsz 960 --batch 4
       .venv\\Scripts\\python.exe train_pilot.py rfdetr --base RFDETRSmall --epochs 15 --imgsz 640 --batch 2
"""
from __future__ import annotations

import argparse
import shutil
import time
from pathlib import Path

from common import EXPORTS, RUNS, TESTSET_EVAL, WEIGHTS, save_json

DATA = TESTSET_EVAL / 'trainset'


def train_yolo(a) -> Path:
    from ultralytics import YOLO
    model = YOLO(str(WEIGHTS / 'ultralytics' / f'{a.base}.pt'))
    name = f'{a.base}-ft{a.imgsz}'
    t = time.time()
    model.train(data=str(DATA / 'yolo' / 'data.yaml'), epochs=a.epochs, imgsz=a.imgsz, batch=a.batch, workers=a.workers,
                project=str(RUNS), name=name, exist_ok=True, plots=False, verbose=False, seed=0, deterministic=False,
                # CCTV: no vertical flips (overhead but not upside down), mild colour, some scale; mosaic as usual
                fliplr=0.5, flipud=0.0, hsv_v=0.5, hsv_s=0.5, scale=0.5, degrees=0.0, close_mosaic=5, patience=100)
    minutes = (time.time() - t) / 60
    best = RUNS / name / 'weights' / 'best.pt'
    onnx = Path(YOLO(str(best)).export(format='onnx', dynamic=True, simplify=True, imgsz=640, opset=17))
    dest = EXPORTS / f'{name}.onnx'
    shutil.copy(onnx, dest)
    save_json(EXPORTS / f'{name}.json', {'name': name, 'onnx': str(dest), 'family': 'yolo', 'size': a.imgsz,
                                         'fixed_size': False, 'train_minutes': round(minutes, 1)})
    return dest


def train_rfdetr(a) -> Path:
    import rfdetr
    cls = getattr(rfdetr, a.base)
    name = f"rfdetr-{a.base.replace('RFDETR', '').lower()[0]}-ft{a.imgsz}"
    out = RUNS / name
    t = time.time()
    model = cls(resolution=a.imgsz)
    model.train(dataset_dir=str(DATA / 'coco'), epochs=a.epochs, batch_size=a.batch, grad_accum_steps=max(1, 8 // a.batch),
                lr=1e-4, output_dir=str(out), tensorboard=False, wandb=False, early_stopping=False, num_workers=a.workers)
    minutes = (time.time() - t) / 60
    ckpt = next((p for p in (out / 'checkpoint_best_total.pth', out / 'checkpoint_best_ema.pth', out / 'checkpoint.pth')
                 if p.exists()), None)
    tuned = cls(resolution=a.imgsz, pretrain_weights=str(ckpt))
    tuned.export(output_dir=str(out / 'export'))
    dest = EXPORTS / f'{name}.onnx'
    shutil.copy(next((out / 'export').glob('*.onnx')), dest)
    save_json(EXPORTS / f'{name}.json', {'name': name, 'onnx': str(dest), 'family': 'rfdetr', 'size': a.imgsz,
                                         'fixed_size': True, 'train_minutes': round(minutes, 1), 'checkpoint': str(ckpt)})
    return dest


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('kind', choices=['yolo', 'rfdetr'])
    ap.add_argument('--base', required=True)
    ap.add_argument('--epochs', type=int, default=20)
    ap.add_argument('--imgsz', type=int, default=640)
    ap.add_argument('--batch', type=int, default=4)
    ap.add_argument('--workers', type=int, default=2)
    a = ap.parse_args()
    print('exported', (train_yolo if a.kind == 'yolo' else train_rfdetr)(a))


if __name__ == '__main__':
    main()
