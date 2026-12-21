"""RF-DETR's fp32 TensorRT engines against ONNX Runtime on the processor, strictly, whatever the service uses.

The service runs RF-DETR in fp16 where that engine passed the fp16 rule (nvr_ai/gate.py), so tests/test_parity.py
may no longer see the fp32 engines; NVR_AI_RFDETR_PRECISION=fp32 brings them back, and they must still match:
matched boxes mean IoU > 0.99, score difference < 0.01, as for D-FINE. Engines come from cache/ (built if missing).
A separate module so its sessions open only after test_parity.py's service has stopped (one 6 GB card).
"""
from __future__ import annotations

import os

import numpy as np
import pytest

from conftest import ROOT, make_config
from nvr_ai import runtime
from nvr_ai.engines import Engines, ort_session_factory
from nvr_ai.models import MODELS
from nvr_ai.preprocess import to_model_input
from test_parity import MAX_SCORE_DIFF, MIN_IOU, compare_dfine, pictures

pytestmark = pytest.mark.gpu


@pytest.fixture(scope='module')
def fp32():
    if os.environ.get('NVR_AI_SKIP_GPU') == '1':
        pytest.skip('NVR_AI_SKIP_GPU=1')
    if 'TensorrtExecutionProvider' not in runtime.ort('trt').get_available_providers():
        pytest.skip('TensorRT provider not available')
    cfg = make_config(ROOT / 'unused', cache_dir=ROOT / 'cache', provider='trt', rfdetr_precision='fp32')
    engines = Engines(cfg, factory=lambda *a: None, verify_models=False)
    make = ort_session_factory(cfg)
    return lambda key: make(MODELS['rfdetr'], key, engines.engine_dir(key, 'fp32'))


@pytest.mark.parametrize('size, batch', [(640, 1), (640, 4), (960, 1)])
def test_rfdetr_fp32_matches_cpu(fp32, size, batch):
    pics = pictures(size, batch)
    x = to_model_input('rfdetr', 'rgba8', memoryview(pics.tobytes()), batch, size)
    ref_boxes, ref_logits = cpu_session(size).run(None, {'input': x})
    session = fp32(('rfdetr', size, batch))
    got_boxes, got_logits = session.run(['dets', 'labels'], {'input': x})
    del session
    for i in range(batch):
        ious, diffs, _top = compare_dfine(ref_logits[i], ref_boxes[i], got_logits[i], got_boxes[i])
        print(f'rfdetr {size}x{batch} fp32 picture {i}: mean IoU {ious.mean():.5f} min {ious.min():.5f}')
        assert ious.mean() > MIN_IOU
        assert diffs.mean() < MAX_SCORE_DIFF


def cpu_session(size: int):
    ort = runtime.ort('trt')
    options = ort.SessionOptions()
    options.log_severity_level = 3
    return ort.InferenceSession(str(ROOT / 'models' / MODELS['rfdetr'].file_for(size)[0]), options,
                                providers=['CPUExecutionProvider'])
