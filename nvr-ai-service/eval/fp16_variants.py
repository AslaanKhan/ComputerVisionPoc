"""Which fp16 TensorRT build of RF-DETR Nano matches the processor? Tries build variants on one shape.

The plain fp16 build of RF-DETR N @ 640 moves a few boxes (mean IoU 0.987 < 0.99, the gate's rule). This builds
variants in eval/cache (not the service's cache) and scores them the way gate_fp16.py does:
  plain        fp16 everywhere TensorRT runs (as the service and the evaluation)
  lnfp32       ONNX Runtime's trt_layer_norm_fp32_fallback (normalisation layers kept in fp32)
  attnfp32     also keeps Softmax on CUDA in fp32
  expfp32      keeps the box-size Exp nodes on CUDA in fp32
  boxfp32      also the two-stage query selection (TopK, GatherElements)
    ..\\.venv\\Scripts\\python.exe fp16_variants.py --size 640 --batch 1 --variants lnfp32,attnfp32
Numbers only go to results/fp16-variants.json.
"""
from __future__ import annotations

import argparse
import time

from gate_fp16 import (SPEC, average_precision, bench, compare, config, cpu_reference, frame_index, load_json,
                       predict, runtime, save_json, RESULTS, TESTSET_EVAL)

HERE_CACHE = RESULTS.parent / 'cache'
BASE_EXCLUDE = 'NonMaxSuppression,NonZero,RoiAlign,GridSample'
VARIANTS = {
    'plain': {},
    'lnfp32': {'trt_layer_norm_fp32_fallback': True},
    'attnfp32': {'trt_layer_norm_fp32_fallback': True, 'trt_op_types_to_exclude': BASE_EXCLUDE + ',Softmax'},
    'expfp32': {'trt_op_types_to_exclude': BASE_EXCLUDE + ',Exp'},
    'boxfp32': {'trt_op_types_to_exclude': BASE_EXCLUDE + ',Exp,TopK,GatherElements'},
}


def session(cfg, size: int, batch: int, variant: str):
    ort = runtime.ort('trt')
    recipe = f'fp16-{variant}'
    edir = HERE_CACHE / 'engines' / recipe / f'rfdetr-svc_{size}x{batch}'
    tdir = HERE_CACHE / 'timing' / recipe
    edir.mkdir(parents=True, exist_ok=True)
    tdir.mkdir(parents=True, exist_ok=True)
    trt = {'trt_fp16_enable': True, 'trt_engine_cache_enable': True, 'trt_engine_cache_path': str(edir),
           'trt_timing_cache_enable': True, 'trt_timing_cache_path': str(tdir),
           'trt_op_types_to_exclude': BASE_EXCLUDE, **VARIANTS[variant]}
    cuda = ('CUDAExecutionProvider', {'arena_extend_strategy': 'kSameAsRequested', 'use_tf32': 0})
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    return ort.InferenceSession(str(cfg.models_dir / SPEC.file_for(size)[0]), opts,
                                providers=[('TensorrtExecutionProvider', trt), cuda, 'CPUExecutionProvider'])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--size', type=int, default=640)
    ap.add_argument('--batch', type=int, default=1)
    ap.add_argument('--variants', default='lnfp32,attnfp32')
    args = ap.parse_args()
    cfg = config.from_env()
    truth = load_json(TESTSET_EVAL / 'truth-pseudo.json')['frames']
    names = [f['name'] for f in frame_index() if f['name'] in truth]
    parity_names = load_json(RESULTS / 'parity-frames.json')
    ref = cpu_reference(cfg, args.size, names)
    ap_ref = average_precision(ref, truth, names, 0.5)
    out_path = RESULTS / 'fp16-variants.json'
    results = load_json(out_path) if out_path.exists() else {}
    import numpy as np
    for variant in args.variants.split(','):
        t = time.perf_counter()
        s = session(cfg, args.size, args.batch, variant)
        s.run(None, {SPEC.input_name: np.zeros((args.batch, 3, args.size, args.size), np.float32)})
        build_s = round(time.perf_counter() - t, 1)
        preds, _ms = predict(s, names, args.size, args.batch)
        par = compare({n: ref[n] for n in parity_names}, {n: preds[n] for n in parity_names})
        ap16 = average_precision(preds, truth, names, 0.5)
        res = {**par, 'ap50_ref': round(ap_ref, 4), 'ap50_fp16': round(ap16, 4), 'build_s': build_s,
               'bench': bench(s, args.size, args.batch)}
        results[f'{variant}@{args.size}x{args.batch}'] = res
        save_json(out_path, results)
        print(variant, res, flush=True)
        del s


if __name__ == '__main__':
    main()
