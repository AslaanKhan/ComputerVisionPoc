"""Run one ONNX person detector over the evaluation frames, or time it, the way nvr-ai-service runs models.

Runs on the service's own interpreter (same onnxruntime-gpu 1.32 + TensorRT 10.16 build), read-only:
    ..\\.venv\\Scripts\\python.exe run_onnx.py <model> --size 640 --provider cuda|cpu|trt32|trt16 [--tiles 2]
    ..\\.venv\\Scripts\\python.exe run_onnx.py <model> --size 640 --provider trt16 --bench 300
<model> is the stem of an exports/*.json written by fetch_models.py. Detections (person only, 1080p pixels,
[x1, y1, x2, y2, score]) go to nvr-lab-testset/eval/preds/<model>@<size>[-tiles]-<provider>.json.

Providers match nvr_ai/runtime.py: TF32 off, one session (one TensorRT engine) per input shape, engine and
timing caches on disk; for transformer detectors (D-FINE, DEIM, RF-DETR) GridSample is kept off TensorRT
(--all-trt puts it back, to show why).
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / 'ortextra'))   # Pillow for this interpreter, outside the service's venv
sys.path.insert(0, str(HERE.parent))          # nvr_ai.runtime: the service's DLL setup, unchanged

import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

from nvr_ai import runtime  # noqa: E402

TESTSET_EVAL = HERE.parent.parent / 'nvr-lab-testset' / 'eval'
FRAMES, PREDS = TESTSET_EVAL / 'frames', TESTSET_EVAL / 'preds'
EXPORTS, CACHE = HERE / 'exports', HERE / 'cache'
DETR = {'dfine', 'deim', 'rfdetr'}
DEFAULT_EXCLUDE = 'NonMaxSuppression,NonZero,RoiAlign'
MEAN_IMNET, STD_IMNET = np.array([0.485, 0.456, 0.406], np.float32), np.array([0.229, 0.224, 0.225], np.float32)
KEEP_SCORE, KEEP_N = 0.01, 300


# -- sessions -----------------------------------------------------------------------------------------------
def session(onnx: str, family: str, tag: str, provider: str, all_trt: bool):
    ort = runtime.ort('cpu' if provider == 'cpu' else 'trt')
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    cuda = ('CUDAExecutionProvider', {'arena_extend_strategy': 'kSameAsRequested', 'use_tf32': 0})
    if provider == 'cpu':
        provs = ['CPUExecutionProvider']
    elif provider == 'cuda':
        provs = [cuda, 'CPUExecutionProvider']
    else:
        fp16 = provider == 'trt16'
        recipe = f"{'fp16' if fp16 else 'fp32'}-notf32{'-alltrt' if all_trt else ''}"
        edir, tdir = CACHE / 'engines' / recipe / tag, CACHE / 'timing' / recipe
        edir.mkdir(parents=True, exist_ok=True)
        tdir.mkdir(parents=True, exist_ok=True)
        trt = {'trt_fp16_enable': fp16, 'trt_engine_cache_enable': True, 'trt_engine_cache_path': str(edir),
               'trt_timing_cache_enable': True, 'trt_timing_cache_path': str(tdir),
               'trt_op_types_to_exclude': DEFAULT_EXCLUDE + ('' if all_trt or family not in DETR else ',GridSample')}
        provs = [('TensorrtExecutionProvider', trt), cuda, 'CPUExecutionProvider']
    return ort.InferenceSession(onnx, opts, providers=provs)


# -- pre-processing -----------------------------------------------------------------------------------------
def stretch(img: Image.Image, size: int) -> np.ndarray:
    return np.asarray(img.resize((size, size), Image.BILINEAR), np.float32) / 255.0


def letterbox(img: Image.Image, size: int, centre: bool, fill: int = 114):
    w, h = img.size
    r = min(size / w, size / h)
    nw, nh = round(w * r), round(h * r)
    canvas = np.full((size, size, 3), fill, np.uint8)
    ox, oy = ((size - nw) // 2, (size - nh) // 2) if centre else (0, 0)
    canvas[oy:oy + nh, ox:ox + nw] = np.asarray(img.resize((nw, nh), Image.BILINEAR))
    return canvas, r, ox, oy


def chw(a: np.ndarray) -> np.ndarray:
    return np.ascontiguousarray(a.transpose(2, 0, 1)[None], np.float32)


# -- post-processing ----------------------------------------------------------------------------------------
def nms(b: np.ndarray, thr: float) -> np.ndarray:
    if not len(b):
        return b
    b = b[np.argsort(-b[:, 4])]
    keep = []
    x1, y1, x2, y2 = b[:, 0], b[:, 1], b[:, 2], b[:, 3]
    area = (x2 - x1) * (y2 - y1)
    idx = np.arange(len(b))
    while len(idx):
        i = idx[0]
        keep.append(i)
        xx1, yy1 = np.maximum(x1[i], x1[idx[1:]]), np.maximum(y1[i], y1[idx[1:]])
        xx2, yy2 = np.minimum(x2[i], x2[idx[1:]]), np.minimum(y2[i], y2[idx[1:]])
        inter = np.clip(xx2 - xx1, 0, None) * np.clip(yy2 - yy1, 0, None)
        iou = inter / (area[i] + area[idx[1:]] - inter + 1e-9)
        idx = idx[1:][iou < thr]
    return b[keep]


def sigmoid(x):
    return 1 / (1 + np.exp(-x))


def cxcywh_norm(boxes: np.ndarray, w: float, h: float) -> np.ndarray:
    cx, cy, bw, bh = boxes.T
    return np.stack([(cx - bw / 2) * w, (cy - bh / 2) * h, (cx + bw / 2) * w, (cy + bh / 2) * h], 1)


class Detector:
    """One family's input and output handling. __call__(PIL RGB image) -> [N, 5] in that image's pixels."""

    def __init__(self, spec: dict, size: int, provider: str, all_trt: bool, tag_suffix: str = ''):
        self.family, self.size = spec['family'], size
        tag = f"{spec['name'].split(' ')[0]}_{size}x1{tag_suffix}"
        self.sess = session(spec['onnx'], self.family, tag, provider, all_trt)
        self.inputs = [i.name for i in self.sess.get_inputs()]
        self.person = 0
        if self.family == 'dfine':
            id2 = json.loads(Path(spec['config']).read_text())['id2label']
            self.person = next(int(k) for k, v in id2.items() if v.lower() == 'person')
        if self.family == 'rfdetr':
            self.person = 1                   # COCO category id 1 in RF-DETR's 91-way head
        if self.family == 'yolox':
            self.grids = self._yolox_grids(size)

    def feeds(self, x: np.ndarray, w: int, h: int) -> dict:
        f = {self.inputs[0]: x}
        if self.family == 'deim':
            f[self.inputs[1]] = np.array([[self.size, self.size]], np.int64)
        return f

    def prepare(self, img: Image.Image):
        s = self.size
        if self.family == 'dfine':
            return chw(stretch(img, s)), None
        if self.family == 'deim':
            return chw(stretch(img, s)), None
        if self.family == 'rfdetr':
            return chw((stretch(img, s) - MEAN_IMNET) / STD_IMNET), None
        if self.family in ('yolo', 'yolo26'):
            c, r, ox, oy = letterbox(img, s, centre=True)
            return chw(c / 255.0), (r, ox, oy)
        if self.family == 'yolox':
            c, r, ox, oy = letterbox(img, s, centre=False)
            return chw(c[..., ::-1].astype(np.float32)), (r, ox, oy)
        if self.family == 'rtmdet':
            c, r, ox, oy = letterbox(img, s, centre=False)
            bgr = c[..., ::-1].astype(np.float32)
            return chw((bgr - [103.53, 116.28, 123.675]) / [57.375, 57.12, 58.395]), (r, ox, oy)
        raise ValueError(self.family)

    def __call__(self, img: Image.Image) -> np.ndarray:
        w, h = img.size
        x, lb = self.prepare(img)
        out = self.sess.run(None, self.feeds(x, w, h))
        b = self.decode(out, w, h, lb)
        b = b[b[:, 4] >= KEEP_SCORE] if len(b) else np.zeros((0, 5))
        return b[np.argsort(-b[:, 4])][:KEEP_N]

    def decode(self, out, w, h, lb) -> np.ndarray:
        s = self.size
        if self.family == 'dfine':
            logits, boxes = out[0][0], out[1][0]
            return np.column_stack([cxcywh_norm(boxes, w, h), sigmoid(logits[:, self.person])])
        if self.family == 'rfdetr':
            names = [o.name for o in self.sess.get_outputs()]
            boxes, logits = out[names.index('dets')][0], out[names.index('labels')][0]
            return np.column_stack([cxcywh_norm(boxes, w, h), sigmoid(logits[:, self.person])])
        if self.family == 'deim':
            names = [o.name for o in self.sess.get_outputs()]
            labels, boxes, scores = (out[names.index(k)][0] for k in ('labels', 'boxes', 'scores'))
            keep = labels == self.person
            bb = boxes[keep] * [w / s, h / s, w / s, h / s]
            return np.column_stack([bb, scores[keep]])
        r, ox, oy = lb
        if self.family == 'yolo':
            p = out[0][0]                                   # 84 x N
            cx, cy, bw, bh, sc = p[0], p[1], p[2], p[3], p[4 + self.person]
            k = sc >= KEEP_SCORE
            b = np.stack([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, sc], 1)[k]
            b = nms(b, 0.7)
        elif self.family == 'yolo26':
            p = out[0][0]                                   # 300 x 6: x1 y1 x2 y2 score class
            b = p[p[:, 5] == self.person][:, :5]
        elif self.family == 'yolox':
            p = out[0][0]
            xy = (p[:, :2] + self.grids[:, :2]) * self.grids[:, 2:3]
            wh = np.exp(p[:, 2:4]) * self.grids[:, 2:3]
            sc = p[:, 4] * p[:, 5 + self.person]
            b = np.column_stack([xy - wh / 2, xy + wh / 2, sc])
            b = nms(b[sc >= KEEP_SCORE], 0.65)
        elif self.family == 'rtmdet':
            dets, labels = out[0][0], out[1][0]
            b = dets[labels == self.person][:, :5]
        else:
            raise ValueError(self.family)
        b = b.copy()
        b[:, [0, 2]] = np.clip((b[:, [0, 2]] - ox) / r, 0, w)
        b[:, [1, 3]] = np.clip((b[:, [1, 3]] - oy) / r, 0, h)
        return b

    @staticmethod
    def _yolox_grids(size: int) -> np.ndarray:
        g = []
        for stride in (8, 16, 32):
            n = size // stride
            yv, xv = np.meshgrid(np.arange(n), np.arange(n), indexing='ij')
            g.append(np.stack([xv.ravel(), yv.ravel(), np.full(n * n, stride)], 1))
        return np.concatenate(g).astype(np.float32)


# -- tiles: the whole frame plus overlapping quarters, for small people ------------------------------------
def tiles(w: int, h: int, n: int, share: float = 0.6):
    tw, th = int(w * share), int(h * share)
    xs = np.linspace(0, w - tw, n).astype(int)
    ys = np.linspace(0, h - th, n).astype(int)
    return [(x, y, tw, th) for y in ys for x in xs]


def run_tiles(det: Detector, img: Image.Image, n: int) -> list[np.ndarray]:
    """[whole-frame boxes, tile boxes]; a tile's box touching an inner tile edge is dropped (a cut person)."""
    w, h = img.size
    parts = []
    for (x, y, tw, th) in tiles(w, h, n):
        b = det(img.crop((x, y, x + tw, y + th)))
        if not len(b):
            continue
        m = 4
        cut = ((b[:, 0] < m) & (x > 0)) | ((b[:, 1] < m) & (y > 0)) | \
              ((b[:, 2] > tw - m) & (x + tw < w)) | ((b[:, 3] > th - m) & (y + th < h))
        b = b[~cut] + [x, y, x, y, 0]
        parts.append(b)
    return [det(img), np.concatenate(parts) if parts else np.zeros((0, 5))]


# -- modes --------------------------------------------------------------------------------------------------
def spec_of(model: str) -> dict:
    return json.loads((EXPORTS / f'{model}.json').read_text())


def frame_names(limit: int | None, names_file: str | None) -> list[str]:
    names = [f['name'] for f in json.loads((FRAMES / 'frames.json').read_text())['frames']]
    if names_file:
        wanted = set(json.loads(Path(names_file).read_text()))
        names = [n for n in names if n in wanted]
    return names[:limit] if limit else names


def predict(args) -> None:
    spec = spec_of(args.model)
    size = args.size or spec['size']
    if spec['fixed_size'] and size != spec['size']:
        sys.exit(f"{args.model} takes {spec['size']} only")
    det = Detector(spec, size, args.provider, args.all_trt)
    names = frame_names(args.limit, args.names)
    out, ms = {}, []
    for i, n in enumerate(names):
        img = Image.open(FRAMES / f'{n}.jpg').convert('RGB')
        t = time.perf_counter()
        if args.tiles:
            whole, parts = run_tiles(det, img, args.tiles)
            out[n] = {'whole': np.round(whole, 2).tolist(), 'tiles': np.round(parts, 2).tolist()}
        else:
            out[n] = np.round(det(img), 2).tolist()
        ms.append((time.perf_counter() - t) * 1000)
        if i % 100 == 0:
            print(f'{args.model}@{size} {args.provider}: {i}/{len(names)}', flush=True)
    suffix = f"{'-tiles' if args.tiles else ''}-{args.provider}{'-alltrt' if args.all_trt else ''}{args.tag}"
    PREDS.mkdir(parents=True, exist_ok=True)
    dest = PREDS / f'{args.model}@{size}{suffix}.json'
    dest.write_text(json.dumps({'model': args.model, 'size': size, 'provider': args.provider, 'family': spec['family'],
                                'frames': out, 'mean_ms_with_pre_post': round(float(np.mean(ms[3:] or ms)), 2)}))
    print('wrote', dest.name, f'{np.mean(ms[3:] or ms):.1f} ms/frame incl. pre/post')


def bench(args) -> None:
    spec = spec_of(args.model)
    size = args.size or spec['size']
    t0 = time.perf_counter()
    det = Detector(spec, size, args.provider, args.all_trt, '-rect' if args.rect else '')
    # --rect: a 16:9 frame letterboxed to the nearest multiple of 32 (how Ultralytics predicts), YOLO only
    hgt = int(np.ceil(size * 9 / 16 / 32) * 32) if args.rect else size
    x = np.random.default_rng(0).random((1, 3, hgt, size), dtype=np.float32)
    feeds = det.feeds(x, size, size)
    det.sess.run(None, feeds)                                   # builds or loads the engine
    ready = time.perf_counter() - t0
    for _ in range(30):
        det.sess.run(None, feeds)
    times = []
    for _ in range(args.bench):
        t = time.perf_counter()
        det.sess.run(None, feeds)
        times.append((time.perf_counter() - t) * 1000)
    times = np.array(times)
    res = {'model': args.model, 'size': size, 'height': hgt, 'provider': args.provider, 'all_trt': args.all_trt,
           'ready_s': round(ready, 1), 'mean_ms': round(float(times.mean()), 2), 'p50_ms': round(float(np.median(times)), 2),
           'p95_ms': round(float(np.percentile(times, 95)), 2), 'providers': det.sess.get_providers(),
           'gpu': runtime.gpu_info(0)}
    print(json.dumps(res))
    with open(HERE / 'results' / 'bench.jsonl', 'a', encoding='utf-8') as f:
        f.write(json.dumps(res) + '\n')


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('model')
    ap.add_argument('--size', type=int)
    ap.add_argument('--provider', default='cuda', choices=['cpu', 'cuda', 'trt32', 'trt16'])
    ap.add_argument('--tiles', type=int, default=0)
    ap.add_argument('--limit', type=int)
    ap.add_argument('--names', help='JSON list of frame names to run on')
    ap.add_argument('--tag', default='')
    ap.add_argument('--all-trt', action='store_true')
    ap.add_argument('--bench', type=int, default=0)
    ap.add_argument('--rect', action='store_true')
    args = ap.parse_args()
    (HERE / 'results').mkdir(exist_ok=True)
    bench(args) if args.bench else predict(args)


if __name__ == '__main__':
    main()
