"""Step 2/3: download candidate and teacher weights and export them to ONNX (eval venv: torch, ultralytics, rfdetr).

Everything lands in eval/weights (downloads) and eval/exports (ONNX). Each ONNX file gets a small JSON beside it
saying how to feed it (family, input size, fixed or any size) for run_onnx.py.

Usage: .venv\\Scripts\\python.exe fetch_models.py [--only yolo,rfdetr,dfine,yolox,rtmdet,deim]
"""
from __future__ import annotations

import argparse
import os
import shutil
import urllib.request
import zipfile
from pathlib import Path

from common import EXPORTS, WEIGHTS, save_json

DFINE = {  # onnx-community exports of ustc-community D-FINE weights (Apache-2.0): any square size, stretch input
    'dfine-n-coco': 'onnx-community/dfine-nano-coco-ONNX',   # dfine_n_coco-ONNX scored far below S here: looks broken
    'dfine-s-coco': 'onnx-community/dfine_s_coco-ONNX',
    'dfine-m-coco': 'onnx-community/dfine_m_coco-ONNX',
    'dfine-s-obj2coco': 'onnx-community/dfine_s_obj2coco-ONNX',
    'dfine-m-obj2coco': 'onnx-community/dfine_m_obj2coco-ONNX',
    'dfine-l-obj2coco': 'onnx-community/dfine_l_obj2coco_e25-ONNX',
    'dfine-x-obj2coco': 'onnx-community/dfine_x_obj2coco-ONNX',     # teacher
}
YOLO = ['yolo11n', 'yolo11s', 'yolo11m', 'yolo26n', 'yolo26s', 'yolo26m']
RFDETR = {'rfdetr-n': ('RFDETRNano', 384), 'rfdetr-s': ('RFDETRSmall', 512), 'rfdetr-m': ('RFDETRMedium', 576),
          'rfdetr-l': ('RFDETRLarge', 704)}
RFDETR_SIZES = (640, 960)
YOLOX = {'yolox-nano': ('yolox_nano.onnx', 416), 'yolox-tiny': ('yolox_tiny.onnx', 416), 'yolox-s': ('yolox_s.onnx', 640)}
YOLOX_URL = 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/'
RTMDET = {  # mmpose's person detectors (COCO + Objects365 person), ONNX for its SDK, as rtmlib uses them
    'rtmdet-nano-person': ('https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/'
                           'rtmdet_nano_8xb32-100e_coco-obj365-person-05d8511e.zip', 320),
    'rtmdet-m-person': ('https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/'
                        'rtmdet_m_8xb32-100e_coco-obj365-person-235e8209.zip', 640),
}
DEIM = {  # DEIMv2 (Apache-2.0 code); ONNX as published by a third party (official repo's export script format)
    'deimv2-n': ('tatsuyaaaaaaa/deimv2-onnx', 'deimv2_hgnetv2_n_coco.onnx', 640),
    'deimv2-s-dinov3': ('tatsuyaaaaaaa/deimv2-onnx', 'deimv2_dinov3_s_coco.onnx', 640),
}


def meta(name: str, onnx: Path, family: str, size: int, fixed: bool, **extra) -> None:
    save_json(EXPORTS / f'{name}.json', {'name': name, 'onnx': str(onnx), 'family': family, 'size': size,
                                         'fixed_size': fixed, **extra})


def fetch(url: str, dest: Path) -> Path:
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        print('downloading', url)
        with urllib.request.urlopen(url, timeout=120) as r, open(dest.with_suffix('.part'), 'wb') as f:
            shutil.copyfileobj(r, f)
        dest.with_suffix('.part').replace(dest)
    return dest


def do_dfine() -> None:
    from huggingface_hub import hf_hub_download
    for name, repo in DFINE.items():
        d = WEIGHTS / name
        onnx = Path(hf_hub_download(repo, 'onnx/model.onnx', local_dir=d))
        cfg = Path(hf_hub_download(repo, 'config.json', local_dir=d))
        meta(name, onnx, 'dfine', 640, False, config=str(cfg))
    base = Path(__file__).resolve().parent.parent / 'models' / 'dfine_s_obj365.onnx'
    cfg = Path(__file__).resolve().parent.parent.parent / 'nvr-viewer/public/vendor/dfine/dfine_s_obj365.config.json'
    meta('dfine-s-obj365', base, 'dfine', 640, False, config=str(cfg))


def do_yolo() -> None:
    from ultralytics import YOLO as Y
    cwd = os.getcwd()
    (WEIGHTS / 'ultralytics').mkdir(parents=True, exist_ok=True)
    os.chdir(WEIGHTS / 'ultralytics')
    try:
        for n in YOLO:
            m = Y(f'{n}.pt')
            out = Path(m.export(format='onnx', dynamic=True, simplify=True, imgsz=640, opset=17, batch=1))
            dest = EXPORTS / f'{n}.onnx'
            shutil.copy(out, dest)
            meta(n, dest, 'yolo', 640, False)  # YOLO26's dynamic export keeps the NMS head
    finally:
        os.chdir(cwd)


def do_rfdetr() -> None:
    import rfdetr
    cwd = os.getcwd()
    (WEIGHTS / 'rfdetr').mkdir(parents=True, exist_ok=True)
    os.chdir(WEIGHTS / 'rfdetr')
    try:
        for name, (cls, native) in RFDETR.items():
            for size in sorted({native, *RFDETR_SIZES}):
                if name == 'rfdetr-l' and size != native:
                    continue  # the teacher runs at its own size only
                dest = EXPORTS / f'{name}-{size}.onnx'
                if not dest.exists():
                    model = getattr(rfdetr, cls)(resolution=size)
                    outdir = WEIGHTS / 'rfdetr' / f'export-{name}-{size}'
                    model.export(output_dir=str(outdir))
                    shutil.copy(next(outdir.glob('*.onnx')), dest)
                meta(f'{name}-{size}', dest, 'rfdetr', size, True, native=native)
    finally:
        os.chdir(cwd)


def do_yolox() -> None:
    for name, (file, size) in YOLOX.items():
        dest = fetch(YOLOX_URL + file, EXPORTS / f'{name}.onnx')
        meta(name, dest, 'yolox', size, True)


def do_rtmdet() -> None:
    for name, (url, size) in RTMDET.items():
        z = fetch(url, WEIGHTS / 'rtmdet' / f'{name}.zip')
        with zipfile.ZipFile(z) as zf:
            member = next(m for m in zf.namelist() if m.endswith('end2end.onnx'))
            dest = EXPORTS / f'{name}.onnx'
            with zf.open(member) as src, open(dest, 'wb') as out:
                shutil.copyfileobj(src, out)
        meta(name, dest, 'rtmdet', size, True)


def do_deim() -> None:
    from huggingface_hub import hf_hub_download
    for name, (repo, file, size) in DEIM.items():
        onnx = Path(hf_hub_download(repo, file, local_dir=WEIGHTS / 'deimv2'))
        meta(name, onnx, 'deim', size, True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--only', default='dfine,yolo,rfdetr,yolox,rtmdet,deim')
    args = ap.parse_args()
    EXPORTS.mkdir(parents=True, exist_ok=True)
    for part in args.only.split(','):
        try:
            globals()[f'do_{part}']()
        except Exception as err:  # noqa: BLE001 - report and carry on with the other families
            print(f'!! {part} failed: {type(err).__name__}: {err}')


if __name__ == '__main__':
    main()
