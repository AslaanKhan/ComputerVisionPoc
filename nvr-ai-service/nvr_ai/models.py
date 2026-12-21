"""The three models the lab uses, exactly as the browser loads them (nvr-viewer/public/vendor/...)."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ModelSpec:
    name: str
    file: str
    sha256: str
    input_name: str
    sizes: tuple[int, ...]
    max_batch: int
    outputs: tuple[str, ...]
    # How RGBA pixels become the model input in the browser (kept identical here):
    channels: tuple[int, int, int]   # which RGBA channel feeds plane 0, 1, 2
    unit_scale: bool                 # True: value / 255 (0..1); False: 0..255 as is


YUNET_OUTPUTS = tuple(f'{k}_{s}' for k in ('cls', 'obj', 'bbox', 'kps') for s in (8, 16, 32))

MODELS: dict[str, ModelSpec] = {
    # dfine.js toInput: red, green, blue planes, each 0..1. Any square size; batch 1..4 (engine-dfine.js MAX_BATCH).
    'dfine': ModelSpec('dfine', 'dfine_s_obj365.onnx',
                       '372feaa33ac6ba67d7df8589628f6abc395b3c6981c4edc70dfcfe2949751120',
                       'pixel_values', (320, 640), 4, ('logits', 'pred_boxes'), (0, 1, 2), True),
    # faces.js toYunetInput: blue, green, red planes, 0..255 (as OpenCV feeds it). Fixed 1 x 3 x 640 x 640.
    'yunet': ModelSpec('yunet', 'face_detection_yunet_2023mar.onnx',
                       '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
                       'input', (640,), 1, YUNET_OUTPUTS, (2, 1, 0), False),
    # faces.js toSfaceInput: red, green, blue planes, 0..255. Fixed 1 x 3 x 112 x 112.
    'sface': ModelSpec('sface', 'face_recognition_sface_2021dec.onnx',
                       '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
                       'data', (112,), 1, ('fc1',), (0, 1, 2), False),
}

# A shape the service keeps one TensorRT engine (and one session) for.
ShapeKey = tuple[str, int, int]  # (model, size, batch)


def key_name(key: ShapeKey) -> str:
    model, size, batch = key
    return f'{model}_{size}x{batch}'
