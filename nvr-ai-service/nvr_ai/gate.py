"""The fp16 parity gate's verdicts: an RF-DETR fp16 engine is used only after it has been checked.

TensorRT's fp16 builds of RF-DETR vary from build to build (investigation/model-eval.md section 5): some match the
processor, some lose 4-10 AP50 points. So every fp16 engine is checked on its own, by eval/gate_fp16.py, against
ONNX Runtime on the processor (fp32) on the evaluation frames:
  - mean IoU >= 0.99 of every confident box (score >= 0.3) on the 30 parity frames, and
  - AP50 on all evaluation frames no more than 0.5 point below the processor's.
The verdict (gate.json) sits in the engine's folder and names the sha256 of each engine file it judged. A rebuilt
engine (new driver, cleared cache) no longer matches, so the service goes back to fp32 until it is checked again.
"""
from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path

VERDICT = 'gate.json'
MIN_MEAN_IOU = 0.99
MAX_AP50_DROP = 0.005


def engine_hashes(engine_dir: Path) -> dict[str, str]:
    """sha256 of each TensorRT engine file in the folder (one per TensorRT part of the graph)."""
    out = {}
    for f in sorted(engine_dir.glob('*.engine')):
        h = hashlib.sha256()
        with f.open('rb') as fh:
            for block in iter(lambda: fh.read(1 << 20), b''):
                h.update(block)
        out[f.name] = h.hexdigest()
    return out


def judge(mean_iou: float, ap50_ref: float, ap50_fp16: float) -> bool:
    return mean_iou >= MIN_MEAN_IOU and ap50_ref - ap50_fp16 <= MAX_AP50_DROP + 1e-9


def write_verdict(engine_dir: Path, facts: dict) -> dict:
    """Records the check of the engine files now in the folder; `facts` holds the measured numbers."""
    passed = judge(facts['mean_iou'], facts['ap50_ref'], facts['ap50_fp16'])
    body = {'passed': passed, 'rule': {'min_mean_iou': MIN_MEAN_IOU, 'max_ap50_drop': MAX_AP50_DROP},
            **facts, 'engines': engine_hashes(engine_dir), 'checkedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z')}
    (engine_dir / VERDICT).write_text(json.dumps(body, indent=1), encoding='utf-8')
    return body


def read_verdict(engine_dir: Path) -> dict | None:
    try:
        return json.loads((engine_dir / VERDICT).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def passed(engine_dir: Path) -> tuple[bool, str]:
    """Whether the engine now in the folder is the one that passed; and why not."""
    verdict = read_verdict(engine_dir)
    if verdict is None:
        return False, 'not checked (run eval/gate_fp16.py)'
    if not verdict.get('passed'):
        return False, (f"failed the parity check (mean IoU {verdict.get('mean_iou')}, AP50 "
                       f"{verdict.get('ap50_ref')} -> {verdict.get('ap50_fp16')})")
    hashes = engine_hashes(engine_dir)
    if not hashes or hashes != verdict.get('engines'):
        return False, 'the engine was rebuilt after its check (run eval/gate_fp16.py again)'
    return True, 'passed'
