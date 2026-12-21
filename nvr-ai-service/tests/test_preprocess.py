"""The service turns pixels into model inputs exactly as the browser does (dfine.js and faces.js)."""
import numpy as np
import pytest

from nvr_ai.preprocess import to_model_input


def js_planes(rgba, size, order, scale):
    """The browser's loops, literally: out[c * n + i] = rgba[p + channel] (/ 255 in double, stored as float32)."""
    n = size * size
    out = np.empty(3 * n, np.float32)
    flat = rgba.reshape(-1, 4)
    for plane, ch in enumerate(order):
        vals = flat[:, ch].astype(np.float64)
        out[plane * n:(plane + 1) * n] = (vals / 255.0 if scale else vals).astype(np.float32)
    return out.reshape(1, 3, size, size)


def test_division_matches_double_precision_for_every_byte():
    v = np.arange(256)
    assert np.array_equal((v / 255.0).astype(np.float32), v.astype(np.float32) / np.float32(255))


@pytest.mark.parametrize('op, size, order, scale', [
    ('dfine', 320, (0, 1, 2), True),    # toInput: R, G, B planes, 0..1
    ('yunet', 640, (2, 1, 0), False),   # toYunetInput: B, G, R planes, 0..255
    ('sface', 112, (0, 1, 2), False),   # toSfaceInput: R, G, B planes, 0..255
])
def test_pixels_become_the_same_input_as_in_the_browser(op, size, order, scale):
    rgba = np.random.default_rng(3).integers(0, 256, (size, size, 4), dtype=np.uint8)
    want = js_planes(rgba, size, order, scale)
    got = to_model_input(op, 'rgba8', memoryview(rgba.tobytes()), 1, size)
    assert got.dtype == np.float32 and got.flags.c_contiguous
    assert np.array_equal(got, want)
    rgb = np.ascontiguousarray(rgba[..., :3])
    assert np.array_equal(to_model_input(op, 'rgb8', memoryview(rgb.tobytes()), 1, size), want)
    assert np.array_equal(to_model_input(op, 'f32', memoryview(want.tobytes()), 1, size), want)


def test_batches_keep_their_order():
    rgba = np.stack([np.full((320, 320, 4), v, np.uint8) for v in (10, 20, 30)])
    got = to_model_input('dfine', 'rgba8', memoryview(rgba.tobytes()), 3, 320)
    assert got.shape == (3, 3, 320, 320)
    assert [round(float(got[i].mean()) * 255) for i in range(3)] == [10, 20, 30]
