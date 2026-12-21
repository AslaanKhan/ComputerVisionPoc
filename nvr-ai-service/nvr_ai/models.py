"""The models the lab uses: two object detectors (RF-DETR Nano, D-FINE S) and the two face models.

D-FINE, YuNet and SFace are exactly the files the browser loads (nvr-viewer/public/vendor/...). RF-DETR Nano is
exported here (eval/export_rfdetr_batch.py, dynamic batch); the lab serves the same file for its WebGPU fallback.
"""
from __future__ import annotations

from dataclasses import dataclass

IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


@dataclass(frozen=True)
class ModelSpec:
    name: str
    files: tuple[tuple[int, str, str], ...]   # (size, file, sha256); size 0: one file for every size
    input_name: str
    sizes: tuple[int, ...]           # sizes the model can take (the config picks which get engines)
    max_batch: int
    outputs: tuple[str, ...]
    # How RGBA pixels become the model input in the browser (kept identical here):
    channels: tuple[int, int, int]   # which RGBA channel feeds plane 0, 1, 2
    unit_scale: bool                 # True: value / 255 (0..1); False: 0..255 as is
    mean: tuple[float, float, float] | None = None   # after unit_scale: (value - mean) / std, per plane
    std: tuple[float, float, float] | None = None
    detector: bool = False           # an object detector (compact outputs; sizes and batches configurable)
    fp16_gated: bool = False         # fp16 engines allowed, each only after it passed the parity gate (gate.py)
    boxes_first: bool = False        # outputs are (boxes, logits) rather than (logits, boxes)

    def file_for(self, size: int) -> tuple[str, str]:
        """(file name, sha256) of the ONNX file that serves this size."""
        for s, file, sha in self.files:
            if s in (0, size):
                return file, sha
        raise KeyError(f'{self.name} has no file for size {size}')

    def all_files(self) -> list[tuple[str, str]]:
        return [(f, h) for _s, f, h in self.files]


YUNET_OUTPUTS = tuple(f'{k}_{s}' for k in ('cls', 'obj', 'bbox', 'kps') for s in (8, 16, 32))

MODELS: dict[str, ModelSpec] = {
    # RF-DETR Nano (Roboflow, Apache-2.0), COCO's 91-way head (person = 1). One file per resolution: the
    # position encodings are made for it. Input: R, G, B planes, value / 255, then ImageNet mean and std.
    # Outputs dets [b,300,4] (centre x, centre y, w, h in 0..1) and labels [b,300,91] (logits).
    'rfdetr': ModelSpec('rfdetr', (
        (640, 'rfdetr_n_640.onnx', 'da6d5d15071f2114a292caccf1a2a5616547ca8e6402ae6259372bb2af003cad'),
        (960, 'rfdetr_n_960.onnx', '9106cc78072e26b033f234ad978e0b6a24111e19344bb22ccc055597f76c7e65'),
    ), 'input', (640, 960), 8, ('dets', 'labels'), (0, 1, 2), True, IMAGENET_MEAN, IMAGENET_STD,
        detector=True, fp16_gated=True, boxes_first=True),
    # dfine.js toInput: red, green, blue planes, each 0..1. Any square size. fp32 only: fp16 breaks its boxes.
    'dfine': ModelSpec('dfine', (
        (0, 'dfine_s_obj365.onnx', '372feaa33ac6ba67d7df8589628f6abc395b3c6981c4edc70dfcfe2949751120'),
    ), 'pixel_values', (320, 640), 4, ('logits', 'pred_boxes'), (0, 1, 2), True, detector=True),
    # faces.js toYunetInput: blue, green, red planes, 0..255 (as OpenCV feeds it). Fixed 1 x 3 x 640 x 640.
    'yunet': ModelSpec('yunet', (
        (0, 'face_detection_yunet_2023mar.onnx', '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'),
    ), 'input', (640,), 1, YUNET_OUTPUTS, (2, 1, 0), False),
    # faces.js toSfaceInput: red, green, blue planes, 0..255. Fixed 1 x 3 x 112 x 112.
    'sface': ModelSpec('sface', (
        (0, 'face_recognition_sface_2021dec.onnx', '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'),
    ), 'data', (112,), 1, ('fc1',), (0, 1, 2), False),
}

DETECTORS = tuple(m for m, s in MODELS.items() if s.detector)

# A shape the service keeps one TensorRT engine (and one session) for.
ShapeKey = tuple[str, int, int]  # (model, size, batch)


def key_name(key: ShapeKey) -> str:
    model, size, batch = key
    return f'{model}_{size}x{batch}'
