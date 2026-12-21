"""Pilot fine-tune data: the 'train' split's frames with teacher pseudo-labels, in YOLO and COCO layouts.

Pictures are hard links (or copies) of eval/frames, inside nvr-lab-testset/eval/trainset only. The 'test' split
(the last ~30 % of each camera's time) is the held-out set; 'guard' frames are never used.
Teacher-unsure people ('ignore' boxes) cannot be marked as "don't care" in YOLO or COCO labels, so in training
pictures they are greyed out (unless they overlap a sure person), instead of teaching the model they are background.
Usage: .venv\\Scripts\\python.exe make_trainset.py
"""
from __future__ import annotations

import os
import shutil

import numpy as np
from PIL import Image

from common import FRAMES, H, TESTSET_EVAL, W, frame_index, load_json, save_json

OUT = TESTSET_EVAL / 'trainset'


def link(src, dest) -> None:
    if dest.exists():
        return
    try:
        os.link(src, dest)
    except OSError:
        shutil.copy(src, dest)


def overlap_share(a, b) -> float:
    """How much of box a lies inside box b."""
    iw = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    ih = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    return iw * ih / max((a[2] - a[0]) * (a[3] - a[1]), 1e-9)


def place(src, dest, sure, unsure) -> int:
    """Hard link, or a copy with the unsure people greyed out; returns how many were greyed."""
    grey = [u for u in unsure if all(overlap_share(u, s) < 0.2 for s in sure)]
    if not grey:
        link(src, dest)
        return 0
    a = np.asarray(Image.open(src).convert('RGB')).copy()
    for x1, y1, x2, y2 in grey:
        a[int(y1):int(np.ceil(y2)), int(x1):int(np.ceil(x2))] = 114
    Image.fromarray(a).save(dest, quality=92)
    return len(grey)


def main() -> None:
    truth = load_json(TESTSET_EVAL / 'truth-pseudo.json')['frames']
    frames = frame_index()
    # Ultralytics needs a validation folder; RF-DETR needs train/valid/test. Validation = test split here
    # (only used for logging / best-epoch choice: reported numbers come from evaluate.py on the same split).
    splits = {'train': [f for f in frames if f['split'] == 'train'], 'valid': [f for f in frames if f['split'] == 'test']}
    for split, items in splits.items():
        (OUT / 'yolo' / 'images' / split).mkdir(parents=True, exist_ok=True)
        (OUT / 'yolo' / 'labels' / split).mkdir(parents=True, exist_ok=True)
        coco_dir = OUT / 'coco' / split
        coco_dir.mkdir(parents=True, exist_ok=True)
        images, anns, greyed = [], [], 0
        for i, f in enumerate(items):
            src = FRAMES / f"{f['name']}.jpg"
            t = truth[f['name']]
            greyed += place(src, OUT / 'yolo' / 'images' / split / src.name, t['boxes'], t['ignore'])
            link(OUT / 'yolo' / 'images' / split / src.name, coco_dir / src.name)
            lines = []
            images.append({'id': i, 'file_name': src.name, 'width': W, 'height': H})
            for b in truth[f['name']]['boxes']:
                x1, y1, x2, y2 = b
                lines.append(f'0 {(x1 + x2) / 2 / W:.6f} {(y1 + y2) / 2 / H:.6f} {(x2 - x1) / W:.6f} {(y2 - y1) / H:.6f}')
                anns.append({'id': len(anns), 'image_id': i, 'category_id': 1, 'bbox': [x1, y1, x2 - x1, y2 - y1],
                             'area': (x2 - x1) * (y2 - y1), 'iscrowd': 0})
            (OUT / 'yolo' / 'labels' / split / f"{f['name']}.txt").write_text('\n'.join(lines))
        coco = {'images': images, 'annotations': anns,
                'categories': [{'id': 0, 'name': 'people', 'supercategory': 'none'},
                               {'id': 1, 'name': 'person', 'supercategory': 'people'}]}
        save_json(coco_dir / '_annotations.coco.json', coco)
        if split == 'valid':
            shutil.copytree(coco_dir, OUT / 'coco' / 'test', dirs_exist_ok=True)
        print(split, len(items), 'frames', len(anns), 'people', greyed, 'unsure greyed out')
    (OUT / 'yolo' / 'data.yaml').write_text(
        f"path: {(OUT / 'yolo').as_posix()}\ntrain: images/train\nval: images/valid\nnames:\n  0: person\n")


if __name__ == '__main__':
    main()
