"""RF-DETR N (COCO, the AI service's ONNX file) for whole frames: people and a few objects.

Same arithmetic as nvr_ai (stretch to size x size, ImageNet normalisation, sigmoid scores, 91 COCO ids).
"""
from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

MODELS = Path(__file__).resolve().parents[2] / 'models'
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
PERSON = 1
# COCO ids worth searching for in an office
OBJECTS = {27: 'backpack', 31: 'handbag', 33: 'suitcase', 44: 'bottle', 47: 'cup', 63: 'laptop', 73: 'laptop',
           77: 'cell phone', 84: 'book', 28: 'umbrella'}
KIND_NAMES = {1: 'person', 27: 'backpack', 28: 'umbrella', 31: 'handbag', 33: 'suitcase', 44: 'bottle',
              47: 'cup', 62: 'chair', 63: 'couch', 72: 'tv', 73: 'laptop', 74: 'mouse', 76: 'keyboard',
              77: 'cell phone', 84: 'book'}


class Detector:
    def __init__(self, size: int = 640, device: str = 'cuda', fp16: bool = False):
        self.size = size
        name = f'rfdetr_n_{size}.onnx'
        providers = ['CUDAExecutionProvider', 'CPUExecutionProvider'] if device == 'cuda' else ['CPUExecutionProvider']
        opts = ort.SessionOptions()
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if device == 'cpu':
            opts.intra_op_num_threads = 4
        self.sess = ort.InferenceSession(str(MODELS / name), opts, providers=providers)
        self.inp = self.sess.get_inputs()[0].name
        self.outs = [o.name for o in self.sess.get_outputs()]

    def prep(self, frames_rgb: list[np.ndarray]) -> np.ndarray:
        batch = np.empty((len(frames_rgb), 3, self.size, self.size), np.float32)
        for i, f in enumerate(frames_rgb):
            small = cv2.resize(f, (self.size, self.size), interpolation=cv2.INTER_LINEAR).astype(np.float32)
            small = (small / 255.0 - MEAN) / STD
            batch[i] = small.transpose(2, 0, 1)
        return batch

    def __call__(self, frames_rgb: list[np.ndarray], min_score: float = 0.35,
                 kinds: tuple[int, ...] | None = (PERSON,)) -> list[np.ndarray]:
        """Per frame: array (n, 6) x1, y1, x2, y2 (pixels), score, coco id."""
        if not frames_rgb:
            return []
        out = self.sess.run(self.outs, {self.inp: self.prep(frames_rgb)})
        named = dict(zip(self.outs, out))
        boxes, logits = named.get('dets', out[0]), named.get('labels', out[1])
        scores = 1 / (1 + np.exp(-logits))
        res = []
        for i, f in enumerate(frames_rgb):
            h, w = f.shape[:2]
            cls = scores[i].argmax(-1)
            sc = scores[i][np.arange(len(cls)), cls]
            keep = sc >= min_score
            if kinds is not None:
                keep &= np.isin(cls, kinds)
            b = boxes[i][keep]
            x1 = (b[:, 0] - b[:, 2] / 2) * w
            y1 = (b[:, 1] - b[:, 3] / 2) * h
            x2 = (b[:, 0] + b[:, 2] / 2) * w
            y2 = (b[:, 1] + b[:, 3] / 2) * h
            arr = np.stack([x1, y1, x2, y2, sc[keep], cls[keep]], 1) if keep.any() else np.zeros((0, 6), np.float32)
            res.append(nms(arr))
        return res


def nms(arr: np.ndarray, iou: float = 0.6) -> np.ndarray:
    if len(arr) < 2:
        return arr
    keep = cv2.dnn.NMSBoxes([[float(a[0]), float(a[1]), float(a[2] - a[0]), float(a[3] - a[1])] for a in arr],
                            [float(a[4]) for a in arr], 0.0, iou)
    return arr[np.array(keep).reshape(-1)] if len(keep) else arr[:0]


RFDETR_CKPT = Path.home() / '.cache' / 'roboflow' / 'models' / 'rf-detr-nano.pth'


class TorchDetector:
    """RF-DETR N in PyTorch on the GPU (same checkpoint the ONNX file was exported from), same pre/post
    processing as Detector (stretch to size x size, ImageNet normalisation, sigmoid, top scores)."""

    def __init__(self, size: int = 640, half: bool = True):
        import rfdetr  # noqa: PLC0415
        import torch  # noqa: PLC0415
        self.torch = torch
        self.size = size
        wrapper = rfdetr.RFDETRNano(resolution=size, pretrain_weights=str(RFDETR_CKPT))
        self.net = wrapper.model.model.to('cuda').eval()
        self.half = half
        if half:
            self.net = self.net.half()
        self.mean = torch.tensor(MEAN, device='cuda').view(1, 3, 1, 1)
        self.std = torch.tensor(STD, device='cuda').view(1, 3, 1, 1)

    def __call__(self, frames_rgb, min_score: float = 0.35, kinds=None):
        torch = self.torch
        if not frames_rgb:
            return []
        with torch.inference_mode():
            x = torch.from_numpy(np.stack([cv2.resize(f, (self.size, self.size)) for f in frames_rgb])).to('cuda')
            x = (x.permute(0, 3, 1, 2).float() / 255 - self.mean) / self.std
            out = self.net(x.half() if self.half else x)
            logits, boxes = out['pred_logits'].float(), out['pred_boxes'].float()
            scores = logits.sigmoid().cpu().numpy()
            boxes = boxes.cpu().numpy()
        res = []
        for i, f in enumerate(frames_rgb):
            h, w = f.shape[:2]
            cls = scores[i].argmax(-1)
            sc = scores[i][np.arange(len(cls)), cls]
            keep = sc >= min_score
            if kinds is not None:
                keep &= np.isin(cls, kinds)
            b = boxes[i][keep]
            arr = np.stack([(b[:, 0] - b[:, 2] / 2) * w, (b[:, 1] - b[:, 3] / 2) * h, (b[:, 0] + b[:, 2] / 2) * w,
                            (b[:, 1] + b[:, 3] / 2) * h, sc[keep], cls[keep]], 1) if keep.any() else np.zeros((0, 6), np.float32)
            res.append(nms(arr))
        return res


SEARCH_KINDS = (PERSON, 27, 28, 31, 33, 44, 47, 73, 77)


def make_detector(backend: str = 'torch'):
    """A callable frames -> per-frame (n, 6) arrays of people and the searchable objects."""
    if backend == 'torch':
        d = TorchDetector()
    elif backend in ('onnx-cpu', 'onnx-cuda'):
        d = Detector(640, device=backend.split('-')[1])
    else:
        raise ValueError(backend)
    return lambda frames: d(frames, min_score=0.3, kinds=SEARCH_KINDS)
