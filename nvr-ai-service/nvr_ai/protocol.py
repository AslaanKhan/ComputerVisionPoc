"""The wire format (version 1). See PROTOCOL.md for the full description with a JavaScript example.

Binary frame (requests and results):
    0..3   magic b'NVA1'
    4..7   header length H, unsigned 32-bit little-endian
    8..    header: UTF-8 JSON, H bytes
    ...    zero padding up to a multiple of 8 bytes from the start of the frame
    ...    payload (tensors, little-endian; each starts at a multiple of 8 bytes from the payload start)

Text frames are JSON control messages (hello, status, warmup, errors).
"""
from __future__ import annotations

import json
import struct
from dataclasses import dataclass

import numpy as np

from .models import MODELS

MAGIC = b'NVA1'
PREFIX = 8
ALIGN = 8
MAX_HEADER = 4096
MAX_ID = 2 ** 53 - 1
VERSION = 1

# Encodings a picture may arrive in: bytes per value and values per pixel.
INPUTS = {
    'f32': (np.dtype('<f4'), 3),   # the model input exactly as the browser builds it (planar)
    'rgba8': (np.dtype('u1'), 4),  # getImageData() pixels as they are; the service converts like the browser
    'rgb8': (np.dtype('u1'), 3),   # the same without alpha
}


class ProtocolError(ValueError):
    """A request the service will not run; `code` goes back to the client."""

    def __init__(self, message: str, code: str = 'bad_request', request_id: int | None = None):
        super().__init__(message)
        self.code = code
        self.request_id = request_id


@dataclass(frozen=True)
class Request:
    id: int
    op: str
    size: int
    batch: int
    input: str
    payload: memoryview
    compact: bool = False  # detectors: best logit and kind per guess instead of all logits (30-60x fewer bytes)


def _align(n: int) -> int:
    return (n + ALIGN - 1) // ALIGN * ALIGN


def pack(header: dict, chunks: list[bytes | memoryview | np.ndarray] = ()) -> bytes:
    """One binary frame; when chunks are given, header['outputs'] gets each one's offset and length."""
    sizes = [memoryview(c).nbytes if not isinstance(c, np.ndarray) else c.nbytes for c in chunks]
    offsets, at = [], 0
    for n in sizes:
        offsets.append(_align(at))
        at = offsets[-1] + n  # no padding after the last one: a request's payload length must be exact
    if isinstance(header.get('outputs'), list):  # a result: say where each tensor is
        header = {**header, 'outputs': [{**o, 'offset': off, 'bytes': n}
                                        for o, off, n in zip(header['outputs'], offsets, sizes)]}
    text = json.dumps(header, separators=(',', ':')).encode()
    start = _align(PREFIX + len(text))
    frame = bytearray(start + at)
    frame[0:4] = MAGIC
    struct.pack_into('<I', frame, 4, len(text))
    frame[PREFIX:PREFIX + len(text)] = text
    for chunk, off, n in zip(chunks, offsets, sizes):
        raw = np.ascontiguousarray(chunk) if isinstance(chunk, np.ndarray) else chunk
        frame[start + off:start + off + n] = memoryview(raw).cast('B')
    return bytes(frame)


def unpack(data: bytes | bytearray | memoryview) -> tuple[dict, memoryview]:
    """Header and payload of one binary frame; ProtocolError when it is not one."""
    view = memoryview(data)
    if view.nbytes < PREFIX or bytes(view[0:4]) != MAGIC:
        raise ProtocolError('not an NVA1 frame')
    (length,) = struct.unpack_from('<I', view, 4)
    if length == 0 or length > MAX_HEADER or PREFIX + length > view.nbytes:
        raise ProtocolError('bad header length')
    try:
        header = json.loads(bytes(view[PREFIX:PREFIX + length]).decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise ProtocolError('header is not JSON') from err
    if not isinstance(header, dict):
        raise ProtocolError('header must be a JSON object')
    return header, view[_align(PREFIX + length):]


def _int(header: dict, key: str, request_id: int | None) -> int:
    value = header.get(key)
    if not isinstance(value, int) or isinstance(value, bool):
        raise ProtocolError(f'{key} must be a whole number', request_id=request_id)
    return value


Limits = dict[str, 'dict[int, int] | tuple[int, ...]']


def parse_request(data: bytes | bytearray | memoryview, limits: Limits | None = None) -> Request:
    """A checked inference request. `limits` narrows each model to the engines configured: {op: {size: max batch}}
    (or {op: (sizes...)}, keeping the model's own largest batch)."""
    header, payload = unpack(data)
    raw_id = header.get('id')
    request_id = raw_id if isinstance(raw_id, int) and not isinstance(raw_id, bool) and 0 <= raw_id <= MAX_ID else None
    if request_id is None:
        raise ProtocolError('id must be a whole number 0..2^53-1')
    op = header.get('op')
    spec = MODELS.get(op) if isinstance(op, str) else None
    if spec is None or (limits is not None and op not in limits):
        offered = sorted(limits) if limits is not None else sorted(MODELS)
        raise ProtocolError(f'unknown op; use one of {offered}', request_id=request_id)
    size = _int(header, 'size', request_id)
    allowed = (limits or {}).get(op, spec.sizes)
    if not isinstance(allowed, dict):
        allowed = {s: spec.max_batch for s in allowed}
    if size not in allowed:
        raise ProtocolError(f'{op} takes size {sorted(allowed)}', request_id=request_id)
    batch = _int(header, 'batch', request_id) if 'batch' in header else 1
    if not 1 <= batch <= allowed[size]:
        raise ProtocolError(f'{op} {size} takes batch 1..{allowed[size]}', request_id=request_id)
    encoding = header.get('input', 'f32')
    if encoding not in INPUTS:
        raise ProtocolError(f'input must be one of {sorted(INPUTS)}', request_id=request_id)
    dtype, per_pixel = INPUTS[encoding]
    want = batch * size * size * per_pixel * dtype.itemsize
    if payload.nbytes != want:
        raise ProtocolError(f'payload is {payload.nbytes} bytes; {op} {encoding} {batch}x{size} needs {want}',
                            request_id=request_id)
    shape = header.get('outputs', 'full')
    if shape not in ('full', 'compact') or (shape == 'compact' and not spec.detector):
        raise ProtocolError('outputs must be "full" (or "compact" for an object detector)', request_id=request_id)
    return Request(request_id, op, size, batch, encoding, payload, shape == 'compact')


COMPACT = ('best_logit', 'best_kind', 'pred_boxes')


def compact_dfine(logits: np.ndarray, boxes: np.ndarray) -> list[np.ndarray]:
    """What dfine.js decode() reads from the logits: each guess's highest logit and its kind (as float32)."""
    return [logits.max(-1), logits.argmax(-1).astype(np.float32), boxes]


def compact(op: str, outputs: list[np.ndarray]) -> list[np.ndarray]:
    """A detector's outputs as COMPACT (RF-DETR answers boxes first, D-FINE logits first)."""
    first, second = outputs
    return compact_dfine(second, first) if MODELS[op].boxes_first else compact_dfine(first, second)


def result_frame(request_id: int, op: str, names: tuple[str, ...], arrays: list[np.ndarray], timing: dict) -> bytes:
    outputs = [{'name': n, 'dtype': 'float32', 'shape': list(a.shape)} for n, a in zip(names, arrays)]
    arrays = [np.ascontiguousarray(a, dtype='<f4') for a in arrays]
    return pack({'id': request_id, 'op': op, 'ok': True, 'outputs': outputs, 'ms': timing}, arrays)


def error_message(code: str, message: str, request_id: int | None = None, **extra) -> str:
    body = {'type': 'error', 'code': code, 'message': message}
    if request_id is not None:
        body['id'] = request_id
    return json.dumps({**body, **extra}, separators=(',', ':'))


def read_outputs(frame: bytes) -> tuple[dict, dict[str, np.ndarray]]:
    """Client side (tests, bench): a result frame's header and its tensors by name."""
    header, payload = unpack(frame)
    out = {}
    for o in header.get('outputs', []):
        arr = np.frombuffer(payload, dtype='<f4', count=o['bytes'] // 4, offset=o['offset'])
        out[o['name']] = arr.reshape(o['shape'])
    return header, out
