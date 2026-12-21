"""Shared paths and small helpers for the person-detector evaluation (research only, never part of the service).

Everything that shows people (frames, crops, training copies, run folders) lives under TESTSET_EVAL, which is
outside every project folder. Weights and ONNX exports live in nvr-ai-service/eval/weights and /exports.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent                                  # ...\New folder
FINDINGS = ROOT / 'nvr-lab-findings'
TESTSET_EVAL = ROOT / 'nvr-lab-testset' / 'eval'
FRAMES = TESTSET_EVAL / 'frames'                           # sampled 1080p frames (.jpg) + frames.json
PREDS = TESTSET_EVAL / 'preds'                             # per-model detections (boxes only)
REVIEW = TESTSET_EVAL / 'review'                           # frames + teacher marks for mark.html
RUNS = TESTSET_EVAL / 'runs'                               # training runs (contain pictures)
WEIGHTS = HERE / 'weights'
EXPORTS = HERE / 'exports'
RESULTS = HERE / 'results'                                 # numbers only (no pictures)

CAMERAS = {'69ad3db5:1': 'Service area', '69ad3db5:16': 'Office Entry'}
SLUG = {'69ad3db5:1': 'service-area', '69ad3db5:16': 'office-entry'}
W, H = 1920, 1080

# Keep Ultralytics and Hugging Face from sending anything anywhere except model downloads.
os.environ.setdefault('YOLO_CONFIG_DIR', str(HERE / '.ultralytics'))
os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
os.environ.setdefault('DO_NOT_TRACK', '1')


def load_json(path: Path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def save_json(path: Path, data) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(data, indent=1), encoding='utf-8')
    tmp.replace(path)


def frame_index() -> list[dict]:
    """[{name, camera, at (ms epoch), file, split, block, crowd_hint}] for every sampled frame."""
    return load_json(FRAMES / 'frames.json')['frames']
