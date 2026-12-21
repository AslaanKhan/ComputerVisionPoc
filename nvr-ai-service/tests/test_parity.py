"""TensorRT through the service against plain ONNX Runtime on the processor (fp32), on fixed synthetic pictures.

Needs the NVIDIA card and the engines in cache/ (the first run builds them: 20-40 minutes).
RF-DETR is checked here in the precision the service chose for each shape. An fp32 engine must match strictly
(below). An fp16 engine is used only when its verdict passes the fp16 rule (nvr_ai/gate.py RULE, approved by the
user on 2026-12-21, measured by eval/gate_fp16.py on real frames); here it must still hold that verdict and stay
close on the synthetic pictures. tests/test_parity_fp32.py checks the fp32 RF-DETR engines strictly as well.
Run only these with:  pytest -m gpu      Skip them with:  pytest -m "not gpu"
Tolerances as in the benchmark: matched boxes IoU > 0.99, score difference < 0.01.
"""
from __future__ import annotations

import os

import numpy as np
import pytest

from conftest import ROOT, Running, make_config
from nvr_ai import gate, runtime
from nvr_ai.models import MODELS
from nvr_ai.preprocess import to_model_input

pytestmark = pytest.mark.gpu
TOP = 30            # strongest guesses of the reference compared per picture
MIN_IOU = 0.99
MAX_SCORE_DIFF = 0.01
# fp16: only the reference's confident guesses (score >= 0.3, as the gate) count on these synthetic pictures; most
# of their top-30 guesses score near 0 and wander in fp16 (IoU down to 0.12 on the gradient), which says nothing.
# The real-frame gate (eval/gate_fp16.py) decides; this floor only catches a broken engine.
FP16_CONFIDENT = 0.3
FP16_MIN_IOU = gate.MIN_MEAN_IOU


def pictures(size: int, count: int = 4) -> np.ndarray:
    """RGBA pictures: noise, a smooth gradient, flat blocks of colour, and blocks over a gradient with noise."""
    rng = np.random.default_rng(7)
    yy, xx = np.mgrid[0:size, 0:size] / size
    grad = np.stack([xx, yy, (xx + yy) / 2], -1)
    blocks = np.zeros((size, size, 3))
    for _ in range(12):
        x0, y0 = rng.integers(0, size - size // 6, 2)
        w, h = rng.integers(size // 12, size // 3, 2)
        blocks[y0:y0 + h, x0:x0 + w] = rng.random(3)
    sets = [rng.random((size, size, 3)), grad, blocks,
            np.clip(grad * 0.5 + blocks * 0.6 + rng.random((size, size, 3)) * 0.08, 0, 1)]
    out = np.zeros((count, size, size, 4), np.uint8)
    for i in range(count):
        out[i, ..., :3] = (sets[i % len(sets)] * 255).round()
        out[i, ..., 3] = 255
    return out


@pytest.fixture(scope='module')
def gpu_service(tmp_path_factory):
    if os.environ.get('NVR_AI_SKIP_GPU') == '1':
        pytest.skip('NVR_AI_SKIP_GPU=1')
    ort = runtime.ort('trt')
    if 'TensorrtExecutionProvider' not in ort.get_available_providers():
        pytest.skip('TensorRT provider not available')
    tmp = tmp_path_factory.mktemp('gpu')
    cfg = make_config(tmp, cache_dir=ROOT / 'cache', provider='trt')
    running = Running(cfg, None, verify_models=True)
    running.wait_ready(timeout=float(os.environ.get('NVR_AI_BUILD_TIMEOUT', 2400)))
    bad = {k: s.error for k, s in running.engines.slots.items() if s.state != 'ready'}
    assert not bad, bad
    yield running
    running.stop()


@pytest.fixture(scope='module')
def cpu():
    ort = runtime.ort('trt')
    cache = {}

    def session(op):
        if op not in cache:
            options = ort.SessionOptions()
            options.log_severity_level = 3
            cache[op] = ort.InferenceSession(str(ROOT / 'models' / MODELS[op[0]].file_for(op[1])[0]), options,
                                             providers=['CPUExecutionProvider'])
        return cache[op]
    return session


def iou(a, b):
    """Boxes as centre x, centre y, width, height (0..1)."""
    a1, a2 = a[..., :2] - a[..., 2:] / 2, a[..., :2] + a[..., 2:] / 2
    b1, b2 = b[..., :2] - b[..., 2:] / 2, b[..., :2] + b[..., 2:] / 2
    inter = np.clip(np.minimum(a2, b2) - np.maximum(a1, b1), 0, None).prod(-1)
    return inter / (a[..., 2:].prod(-1) + b[..., 2:].prod(-1) - inter + 1e-9)


def sigmoid(x):
    return 1 / (1 + np.exp(-x))


def compare_dfine(ref_logits, ref_boxes, got_logits, got_boxes):
    """For each of the reference's strongest guesses, the best same-kind guess in the other output."""
    pa, pb = sigmoid(ref_logits), sigmoid(got_logits)
    sa, ca, sb, cb = pa.max(1), pa.argmax(1), pb.max(1), pb.argmax(1)
    ious, diffs = [], []
    for i in np.argsort(-sa)[:TOP]:
        cand = np.where(cb == ca[i])[0]
        if len(cand) == 0:
            ious.append(0.0)
            diffs.append(float(sa[i]))
            continue
        ov = iou(ref_boxes[i][None], got_boxes[cand])
        j = cand[ov.argmax()]
        ious.append(float(ov.max()))
        diffs.append(abs(float(sa[i] - sb[j])))
    top_a, top_b = np.sort(sa)[::-1][:TOP], np.sort(sb)[::-1][:TOP]
    return np.array(ious), np.array(diffs), float(np.abs(top_a - top_b).max())


@pytest.mark.parametrize('size, batch', [(640, 1), (320, 1), (320, 4), (640, 4), (640, 2), (320, 3)])
def test_dfine_matches_cpu(gpu_service, client_for, cpu, size, batch):
    pics = pictures(size, batch)
    header, out = client_for(gpu_service).infer('dfine', size, batch, pics, 'rgba8')
    x = to_model_input('dfine', 'rgba8', memoryview(pics.tobytes()), batch, size)
    ref_logits, ref_boxes = cpu(('dfine', size)).run(None, {'pixel_values': x})
    for i in range(batch):
        ious, diffs, top_diff = compare_dfine(ref_logits[i], ref_boxes[i], out['logits'][i], out['pred_boxes'][i])
        print(f'dfine {size}x{batch} picture {i}: mean IoU {ious.mean():.5f} min {ious.min():.5f}, '
              f'mean |score diff| {diffs.mean():.5f}, top-{TOP} score diff max {top_diff:.5f}')
        assert ious.mean() > MIN_IOU
        assert diffs.mean() < MAX_SCORE_DIFF
        assert top_diff < MAX_SCORE_DIFF


def test_yunet_matches_cpu(gpu_service, client_for, cpu):
    pics = pictures(640, 4)
    session = cpu(('yunet', 640))
    for i in range(4):
        _h, out = client_for(gpu_service).infer('yunet', 640, 1, pics[i:i + 1], 'rgba8')
        x = to_model_input('yunet', 'rgba8', memoryview(pics[i:i + 1].tobytes()), 1, 640)
        ref = dict(zip(MODELS['yunet'].outputs, session.run(list(MODELS['yunet'].outputs), {'input': x})))
        for s in (8, 16, 32):
            score_ref = np.sqrt(np.clip(ref[f'cls_{s}'], 0, 1) * np.clip(ref[f'obj_{s}'], 0, 1))
            score_got = np.sqrt(np.clip(out[f'cls_{s}'], 0, 1) * np.clip(out[f'obj_{s}'], 0, 1))
            assert np.abs(score_ref - score_got).max() < MAX_SCORE_DIFF
            for k in ('bbox', 'kps'):
                assert np.abs(ref[f'{k}_{s}'] - out[f'{k}_{s}']).max() < 0.05, (k, s)


def test_sface_matches_cpu(gpu_service, client_for, cpu):
    pics = pictures(112, 4)
    for i in range(4):
        _h, out = client_for(gpu_service).infer('sface', 112, 1, pics[i:i + 1], 'rgba8')
        x = to_model_input('sface', 'rgba8', memoryview(pics[i:i + 1].tobytes()), 1, 112)
        (ref,) = cpu(('sface', 112)).run(None, {'data': x})
        a, b = ref[0] / np.linalg.norm(ref[0]), out['fc1'][0] / np.linalg.norm(out['fc1'][0])
        assert float(a @ b) > 0.9999


@pytest.mark.parametrize('size, batch', [(640, 1), (640, 2), (640, 3), (640, 4), (640, 8), (960, 1)])
def test_rfdetr_matches_cpu(gpu_service, client_for, cpu, size, batch):
    pics = pictures(size, batch)
    header, out = client_for(gpu_service).infer('rfdetr', size, batch, pics, 'rgba8')
    precision = header['ms']['precision']
    x = to_model_input('rfdetr', 'rgba8', memoryview(pics.tobytes()), batch, size)
    ref_boxes, ref_logits = cpu(('rfdetr', size)).run(None, {'input': x})
    for i in range(batch):
        ious, diffs, top_diff = compare_dfine(ref_logits[i], ref_boxes[i], out['labels'][i], out['dets'][i])
        print(f'rfdetr {size}x{batch} ({precision}) picture {i}: mean IoU {ious.mean():.5f} min {ious.min():.5f}, '
              f'mean |score diff| {diffs.mean():.5f}, top-{TOP} score diff max {top_diff:.5f}')
        if precision == 'fp32':
            assert ious.mean() > MIN_IOU
            assert diffs.mean() < MAX_SCORE_DIFF
        else:
            assert precision == 'fp16'
            top = np.sort(sigmoid(ref_logits[i]).max(1))[::-1][:TOP]
            confident = ious[top >= FP16_CONFIDENT]
            print(f'  fp16: {len(confident)} confident guesses, mean IoU '
                  f'{confident.mean() if len(confident) else float("nan"):.5f}')
            if len(confident):
                assert confident.mean() >= FP16_MIN_IOU
    if precision == 'fp16':
        ok, why = gate.passed(gpu_service.engines.engine_dir(('rfdetr', size, header['ms']['batch']), 'fp16'))
        assert ok, why
