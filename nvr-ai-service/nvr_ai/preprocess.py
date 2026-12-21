"""Pictures to model inputs, the same arithmetic as the browser (dfine.js toInput, faces.js toYunetInput/toSfaceInput).

The browser computes value / 255 in double precision and stores it as float32. Dividing float32 by float32(255)
gives the same float32 for every byte value (checked in tests/test_preprocess.py), so this matches bit for bit.
"""
from __future__ import annotations

import numpy as np

from .models import MODELS
from .protocol import INPUTS

_255 = np.float32(255)


def to_model_input(op: str, encoding: str, payload: memoryview, batch: int, size: int) -> np.ndarray:
    """A C-contiguous float32 array (batch, 3, size, size) for the model `op`. Payload length is already checked."""
    dtype, per_pixel = INPUTS[encoding]
    if encoding == 'f32':
        # A copy: a view into the message is read-only and only 8-byte aligned, which made runs ~7 ms slower.
        return np.frombuffer(payload, dtype=dtype).reshape(batch, 3, size, size).copy()
    spec = MODELS[op]
    pixels = np.frombuffer(payload, dtype=np.uint8).reshape(batch, size, size, per_pixel)
    out = np.empty((batch, 3, size, size), dtype=np.float32)
    for plane, channel in enumerate(spec.channels):
        out[:, plane] = pixels[..., channel]
    if spec.unit_scale:
        np.divide(out, _255, out=out)
    return out
