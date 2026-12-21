"""The fp16 parity gate's verdicts: an RF-DETR fp16 engine is used only after it has been checked.

TensorRT's fp16 builds of RF-DETR vary from build to build (investigation/model-eval.md section 5): some match the
processor, some lose 4-10 AP50 points. So every fp16 engine is checked on its own, by eval/gate_fp16.py, against
ONNX Runtime on the processor (fp32, same model file) on the evaluation frames.

The rule (RULE, approved by the user on 2026-12-21; it replaced "mean IoU >= 0.99", which every RF-DETR fp16 build
missed at about 0.987 with AP50 unchanged): it judges what the lab acts on.
  - person AP50 on the 440 evaluation frames no more than 0.5 point below the processor's;
  - at each score the lab acts on for people (OPERATING_SCORES: 0.45 shows a person, 0.5 starts a tracked person),
    recall (people found, pseudo ground truth, IoU 0.5) no more than 0.5 point below the processor's, and the
    share of false positives among the boxes kept (1 - precision) no more than 0.5 point above it;
  - mean IoU of every confident processor box (score >= 0.3) to its best fp16 box on the 30 parity frames >= 0.98.
fp32 engines are not judged here: tests/test_parity.py holds them to the strict match (IoU about 0.999).

The verdict (gate.json) sits in the engine's folder, names the sha256 of each engine file it judged, and keeps the
measured numbers; it is judged again against RULE when read, so a verdict made under another rule no longer counts.
A rebuilt engine (new driver, cleared cache) no longer matches, so the service goes back to fp32 until it is checked.
"""
from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path

VERDICT = 'gate.json'
MIN_MEAN_IOU = 0.98
MAX_AP50_DROP = 0.005
MAX_RECALL_DROP = 0.005
MAX_FP_SHARE_RISE = 0.005
OPERATING_SCORES = (0.45, 0.5)   # public/js/lab: inventory.js SHOW_SCORE, people.js minScore
RULE = {'name': 'fp16-v2', 'approved': 'user, 2026-12-21', 'min_mean_iou': MIN_MEAN_IOU,
        'max_ap50_drop': MAX_AP50_DROP, 'max_recall_drop': MAX_RECALL_DROP,
        'max_fp_share_rise': MAX_FP_SHARE_RISE, 'operating_scores': list(OPERATING_SCORES)}
EPS = 1e-9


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


def judge(facts: dict) -> tuple[bool, list[str]]:
    """Whether measured numbers pass RULE; and each reason they do not.

    facts: mean_iou, ap50_ref, ap50_fp16, and operating: {score: {'ref': {recall, fp_share}, 'fp16': {...}}}.
    """
    why = []
    if facts.get('mean_iou') is None or facts['mean_iou'] < MIN_MEAN_IOU:
        why.append(f"mean IoU {facts.get('mean_iou')} < {MIN_MEAN_IOU}")
    if facts.get('ap50_ref') is None or facts.get('ap50_fp16') is None:
        why.append('AP50 not measured')
    elif facts['ap50_ref'] - facts['ap50_fp16'] > MAX_AP50_DROP + EPS:
        why.append(f"AP50 {facts['ap50_ref']} -> {facts['ap50_fp16']}")
    operating = facts.get('operating') or {}
    for score in OPERATING_SCORES:
        at = operating.get(str(score)) or operating.get(score)
        if not at:
            why.append(f'not measured at score {score}')
            continue
        ref, f16 = at['ref'], at['fp16']
        if ref['recall'] - f16['recall'] > MAX_RECALL_DROP + EPS:
            why.append(f"recall at {score} {ref['recall']} -> {f16['recall']}")
        if f16['fp_share'] - ref['fp_share'] > MAX_FP_SHARE_RISE + EPS:
            why.append(f"false positives at {score} {ref['fp_share']} -> {f16['fp_share']}")
    return not why, why


def write_verdict(engine_dir: Path, facts: dict) -> dict:
    """Records the check of the engine files now in the folder; `facts` holds the measured numbers."""
    ok, why = judge(facts)
    body = {'passed': ok, 'why': why, 'rule': RULE, **facts, 'engines': engine_hashes(engine_dir),
            'checkedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z')}
    (engine_dir / VERDICT).write_text(json.dumps(body, indent=1), encoding='utf-8')
    return body


def read_verdict(engine_dir: Path) -> dict | None:
    try:
        return json.loads((engine_dir / VERDICT).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def passed(engine_dir: Path) -> tuple[bool, str]:
    """Whether the engine now in the folder is the one that passed the current rule; and why not."""
    verdict = read_verdict(engine_dir)
    if verdict is None:
        return False, 'not checked (run eval/gate_fp16.py)'
    if (verdict.get('rule') or {}).get('name') != RULE['name']:
        return False, 'checked under an older rule (run eval/gate_fp16.py again)'
    ok, why = judge(verdict)
    if not ok:
        return False, 'failed the parity check (' + '; '.join(why) + ')'
    hashes = engine_hashes(engine_dir)
    if not hashes or hashes != verdict.get('engines'):
        return False, 'the engine was rebuilt after its check (run eval/gate_fp16.py again)'
    return True, 'passed'
