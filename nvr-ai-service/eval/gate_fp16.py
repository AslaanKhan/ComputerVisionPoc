"""The fp16 parity gate for the service's RF-DETR engines (nvr_ai/gate.py says what it decides and why).

For each RF-DETR shape the service plans (size x batch), this builds the fp16 TensorRT engine in the service's
own cache, with the service's own session options, and checks it against ONNX Runtime on the processor (fp32,
the same model file) on the evaluation frames, under nvr_ai/gate.py RULE (approved by the user on 2026-12-21):
  - person AP50 against the pseudo ground truth on all 440 frames: at most 0.5 point below the processor's;
  - at the lab's people scores (0.45 shown, 0.5 tracked): recall at most 0.5 point lower, false-positive share
    (1 - precision) at most 0.5 point higher than the processor's;
  - mean IoU of every confident processor box (score >= 0.3) to its best TensorRT box, on the 30 parity frames
    (results/parity-frames.json): at least 0.98.
The verdict is written next to the engine (gate.json, bound to the engine files' sha256), and the service uses
that fp16 engine only when it passed. A failed shape is built again (fresh tactics) up to --attempts times.

Run with the AI service STOPPED (both use the card), from this folder, on the service's interpreter:
    ..\\.venv\\Scripts\\python.exe gate_fp16.py                 # every planned RF-DETR shape
    ..\\.venv\\Scripts\\python.exe gate_fp16.py --shapes 640x1  # some
Frames never leave this PC; results/gate-fp16.json holds numbers only.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / 'ortextra'))   # Pillow for this interpreter, outside the service's venv
sys.path.insert(0, str(HERE.parent))          # the service's own code
sys.path.insert(0, str(HERE))

import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

from common import FRAMES, PREDS, RESULTS, TESTSET_EVAL, frame_index, load_json, save_json  # noqa: E402
from metrics import average_precision, operating_stats  # noqa: E402
from parity import compare  # noqa: E402
from nvr_ai import config, gate, runtime  # noqa: E402
from nvr_ai.engines import Engines, ort_session_factory, sha256_of  # noqa: E402
from nvr_ai.models import MODELS, key_name  # noqa: E402

SPEC = MODELS['rfdetr']
PERSON = 1                      # COCO category id 1 in RF-DETR's 91-way head
KEEP_SCORE, KEEP_N = 0.01, 300  # as run_onnx.py
W, H = 1920, 1080
MEAN, STD = np.array(SPEC.mean, np.float32), np.array(SPEC.std, np.float32)


def load_frame(name: str, size: int) -> np.ndarray:
    """One evaluation frame as the model input (as run_onnx.py: stretched, value / 255, ImageNet mean and std)."""
    img = Image.open(FRAMES / f'{name}.jpg').convert('RGB').resize((size, size), Image.BILINEAR)
    return ((np.asarray(img, np.float32) / 255.0 - MEAN) / STD).transpose(2, 0, 1)


def decode(dets: np.ndarray, labels: np.ndarray) -> list:
    """Person boxes in 1080p pixels [x1, y1, x2, y2, score], strongest first, as run_onnx.py."""
    cx, cy, bw, bh = dets.T
    score = 1 / (1 + np.exp(-labels[:, PERSON]))
    b = np.stack([(cx - bw / 2) * W, (cy - bh / 2) * H, (cx + bw / 2) * W, (cy + bh / 2) * H, score], 1)
    b = b[b[:, 4] >= KEEP_SCORE]
    return np.round(b[np.argsort(-b[:, 4])][:KEEP_N], 2).tolist()


def predict(session, names: list[str], size: int, batch: int) -> tuple[dict, float]:
    """Boxes per frame, the frames fed `batch` at a time (the last batch padded); and the mean ms per run."""
    out, runs = {}, []
    with ThreadPoolExecutor(4) as pool:
        for i in range(0, len(names), batch):
            part = names[i:i + batch]
            x = np.stack(list(pool.map(lambda n: load_frame(n, size), part)))
            if len(part) < batch:
                x = np.concatenate([x, np.zeros((batch - len(part), *x.shape[1:]), np.float32)])
            t = time.perf_counter()
            dets, labels = session.run(['dets', 'labels'], {SPEC.input_name: np.ascontiguousarray(x)})
            runs.append((time.perf_counter() - t) * 1000)
            for j, n in enumerate(part):
                out[n] = decode(dets[j], labels[j])
    return out, float(np.median(runs[2:] or runs))


def cpu_reference(cfg, size: int, names: list[str]) -> dict:
    """ONNX Runtime on the processor, fp32, same model file; cached by the file's sha256."""
    file, sha = SPEC.file_for(size)
    cache = PREDS / f'service-rfdetr-n-{size}@{size}-cpu.json'
    if cache.exists():
        body = load_json(cache)
        if body.get('sha256') == sha and set(names) <= set(body['frames']):
            return body['frames']
    ort = runtime.ort('trt')
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    sess = ort.InferenceSession(str(cfg.models_dir / file), opts, providers=['CPUExecutionProvider'])
    t = time.perf_counter()
    frames, _ms = predict(sess, names, size, 1)
    print(f'  processor reference at {size}: {len(names)} frames in {time.perf_counter() - t:.0f} s', flush=True)
    save_json(cache, {'model': file, 'sha256': sha, 'provider': 'cpu', 'frames': frames})
    return frames


def bench(session, size: int, batch: int, runs: int = 200) -> dict:
    x = np.random.default_rng(0).standard_normal((batch, 3, size, size)).astype(np.float32)
    for _ in range(20):
        session.run(None, {SPEC.input_name: x})
    t = []
    for _ in range(runs):
        s = time.perf_counter()
        session.run(None, {SPEC.input_name: x})
        t.append((time.perf_counter() - s) * 1000)
    return {'p50_ms': round(float(np.median(t)), 2), 'mean_ms': round(float(np.mean(t)), 2),
            'per_frame_ms': round(float(np.median(t)) / batch, 2)}


def at_scores(ref: dict, preds: dict, truth: dict, names: list[str]) -> dict:
    """Recall and false-positive share (1 - precision) of the processor and of fp16 at each lab score."""
    def one(p, score):
        st = operating_stats(p, truth, names, score)
        return {'recall': st['recall'], 'fp_share': round(1 - st['precision'], 4), 'tp': st['counts']['tp'],
                'fp': st['counts']['fp']}
    return {str(s): {'ref': one(ref, s), 'fp16': one(preds, s)} for s in gate.OPERATING_SCORES}


def check(cfg, engines, key, names, parity_names, truth, ref, attempts: int) -> dict:
    _m, size, batch = key
    edir = engines.engine_dir(key, 'fp16')
    make = ort_session_factory(cfg)
    ap_ref = average_precision(ref, truth, names, 0.5)
    for attempt in range(1, attempts + 1):
        cached = any(edir.glob('*.engine'))
        t = time.perf_counter()
        session = make(SPEC, key, edir, True)
        session.run(None, {SPEC.input_name: np.zeros((batch, 3, size, size), np.float32)})  # builds or loads
        build_s = round(time.perf_counter() - t, 1)
        print(f'  {key_name(key)} attempt {attempt}: engine {"loaded" if cached else "built"} in {build_s} s', flush=True)
        preds, run_ms = predict(session, names, size, batch)
        par = compare({n: ref[n] for n in parity_names}, {n: preds[n] for n in parity_names})
        ap16 = average_precision(preds, truth, names, 0.5)
        facts = {'shape': key_name(key), 'attempt': attempt, 'engine_cached': cached, 'build_s': build_s,
                 'mean_iou': par['mean_iou'], 'min_iou': par['min_iou'], 'boxes': par['boxes'],
                 'boxes_moved': par['boxes_moved'], 'max_score_change': par['max_score_change'],
                 'ap50_ref': round(ap_ref, 4), 'ap50_fp16': round(ap16, 4),
                 'operating': at_scores(ref, preds, truth, names), 'reference': 'ONNX Runtime CPU fp32',
                 'frames': len(names), 'parity_frames': len(parity_names), 'run_ms_median': round(run_ms, 2),
                 'model_sha256': SPEC.file_for(size)[1], 'bench': bench(session, size, batch)}
        verdict = gate.write_verdict(edir, facts)
        ops = ', '.join(f"@{s} recall {v['ref']['recall']}->{v['fp16']['recall']} fp {v['ref']['fp_share']}->"
                        f"{v['fp16']['fp_share']}" for s, v in facts['operating'].items())
        print(f"  {key_name(key)}: {'PASSED' if verdict['passed'] else 'failed ' + str(verdict['why'])}: mean IoU "
              f"{par['mean_iou']} (min {par['min_iou']}, {par['boxes_moved']} of {par['boxes']} moved), AP50 "
              f"{ap_ref:.4f} -> {ap16:.4f}, {ops}, {facts['bench']['p50_ms']} ms a run", flush=True)
        del session
        if verdict['passed'] or attempt == attempts:
            return {k: v for k, v in verdict.items() if k != 'engines'}
        shutil.rmtree(edir, ignore_errors=True)   # fp16 tactics differ between builds: try a fresh one
    raise AssertionError('unreachable')


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--shapes', help='e.g. 640x1,640x8 (default: every RF-DETR shape the service plans)')
    ap.add_argument('--attempts', type=int, default=2)
    args = ap.parse_args()
    cfg = config.from_env()
    engines = Engines(cfg, factory=lambda *a: None)
    keys = [k for k in engines.slots if k[0] == 'rfdetr']
    if args.shapes:
        want = {tuple(int(v) for v in s.split('x')) for s in args.shapes.split(',')}
        keys = [k for k in keys if (k[1], k[2]) in want]
    for size in {k[1] for k in keys}:
        file, sha = SPEC.file_for(size)
        if sha256_of(cfg.models_dir / file) != sha:
            sys.exit(f'{file} does not match its pinned sha256')
    truth = load_json(TESTSET_EVAL / 'truth-pseudo.json')['frames']
    names = [f['name'] for f in frame_index() if f['name'] in truth]
    parity_names = load_json(RESULTS / 'parity-frames.json')
    results = load_json(RESULTS / 'gate-fp16.json') if (RESULTS / 'gate-fp16.json').exists() else {}
    results = {k: v for k, v in results.items() if (v.get('rule') or {}).get('name') == gate.RULE['name']}
    refs = {}
    for key in keys:
        size = key[1]
        print(f'{key_name(key)}:', flush=True)
        refs.setdefault(size, cpu_reference(cfg, size, names))
        results[key_name(key)] = check(cfg, engines, key, names, parity_names, truth, refs[size], args.attempts)
        save_json(RESULTS / 'gate-fp16.json', results)
    print(json.dumps({k: (v['passed'], v['mean_iou'], v['ap50_ref'], v['ap50_fp16']) for k, v in results.items()}, indent=1))


if __name__ == '__main__':
    main()
