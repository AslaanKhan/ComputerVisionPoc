import json
import struct

import numpy as np
import pytest

from nvr_ai.protocol import MAGIC, ProtocolError, pack, parse_request, read_outputs, result_frame, unpack


def frame(header, payload=b''):
    return pack(header, [payload] if payload else [])


def dfine_header(**over):
    return {'id': 7, 'op': 'dfine', 'size': 320, 'batch': 1, 'input': 'rgba8', **over}


def test_pack_unpack_round_trip_and_alignment():
    data = frame({'id': 1, 'op': 'x'}, b'abc')
    header, payload = unpack(data)
    assert header == {'id': 1, 'op': 'x'}
    assert bytes(payload) == b'abc'
    assert (len(data) - payload.nbytes) % 8 == 0  # payload starts on an 8-byte boundary


def test_result_frame_offsets_are_aligned_and_readable():
    a = np.arange(6, dtype=np.float32).reshape(2, 3)
    b = np.arange(5, dtype=np.float32)  # 20 bytes: the next tensor must still start on a multiple of 8
    c = np.ones((1, 2), np.float32)
    header, out = read_outputs(result_frame(3, 'dfine', ('a', 'b', 'c'), [a, b, c], {'infer': 1.0}))
    assert header['id'] == 3 and header['ok'] is True
    assert [o['offset'] % 8 for o in header['outputs']] == [0, 0, 0]
    np.testing.assert_array_equal(out['a'], a)
    np.testing.assert_array_equal(out['b'], b)
    np.testing.assert_array_equal(out['c'], c)


def test_valid_request_parses():
    req = parse_request(frame(dfine_header(), b'\0' * (320 * 320 * 4)))
    assert (req.id, req.op, req.size, req.batch, req.input) == (7, 'dfine', 320, 1, 'rgba8')


@pytest.mark.parametrize('data, message', [
    (b'', 'not an NVA1'),
    (b'XXXX\0\0\0\0', 'not an NVA1'),
    (MAGIC + struct.pack('<I', 0), 'bad header length'),
    (MAGIC + struct.pack('<I', 10_000) + b'{}', 'bad header length'),
    (MAGIC + struct.pack('<I', 100) + b'{}', 'bad header length'),   # says 100, has 2
    (MAGIC + struct.pack('<I', 3) + b'\xff\xfe{', 'not JSON'),
    (MAGIC + struct.pack('<I', 2) + b'[]', 'JSON object'),
])
def test_broken_frames_are_refused(data, message):
    with pytest.raises(ProtocolError, match=message):
        parse_request(data)


@pytest.mark.parametrize('over, message', [
    ({'id': 'x'}, 'id must'),
    ({'id': True}, 'id must'),
    ({'id': -1}, 'id must'),
    ({'id': 2 ** 60}, 'id must'),
    ({'op': 'nope'}, 'unknown op'),
    ({'op': ['dfine']}, 'unknown op'),
    ({'size': 321}, 'takes size'),
    ({'size': 320.0}, 'whole number'),
    ({'batch': 5}, 'batch 1..4'),
    ({'batch': 0}, 'batch 1..4'),
    ({'input': 'png'}, 'input must'),
    ({'op': 'yunet', 'size': 640, 'batch': 2}, 'batch 1..1'),
])
def test_bad_fields_are_refused_with_the_id_when_known(over, message):
    with pytest.raises(ProtocolError, match=message) as err:
        parse_request(frame(dfine_header(**over), b'\0' * 16))
    if 'id' not in over:
        assert err.value.request_id == 7


@pytest.mark.parametrize('extra', [-1, 1, 4])
def test_payload_must_have_the_exact_length(extra):
    with pytest.raises(ProtocolError, match='payload is'):
        parse_request(frame(dfine_header(), b'\0' * (320 * 320 * 4 + extra)))


def test_sizes_can_be_narrowed_to_the_engines_configured():
    with pytest.raises(ProtocolError, match='takes size'):
        parse_request(frame(dfine_header(size=640), b'\0' * (640 * 640 * 4)), {'dfine': (320,)})


def test_header_must_not_be_huge():
    big = json.dumps({'id': 1, 'pad': 'x' * 5000}).encode()
    with pytest.raises(ProtocolError, match='bad header length'):
        unpack(MAGIC + struct.pack('<I', len(big)) + big)


def test_compact_dfine_matches_full_decoding():
    from nvr_ai.protocol import compact_dfine
    logits = np.random.default_rng(0).normal(size=(2, 300, 366)).astype(np.float32)
    boxes = np.random.default_rng(1).random((2, 300, 4), dtype=np.float32)
    best, kind, b = compact_dfine(logits, boxes)
    assert np.array_equal(best, logits.max(-1)) and np.array_equal(kind, logits.argmax(-1))
    assert b is boxes


def test_rfdetr_takes_up_to_eight_pictures_unless_narrowed():
    req = parse_request(frame(dfine_header(op='rfdetr', size=640, batch=8), b'\0' * (8 * 640 * 640 * 4)))
    assert (req.op, req.size, req.batch) == ('rfdetr', 640, 8)
    with pytest.raises(ProtocolError, match='batch 1..8'):
        parse_request(frame(dfine_header(op='rfdetr', size=640, batch=9), b'\0' * 16))
    with pytest.raises(ProtocolError, match='rfdetr 960 takes batch 1..4'):
        parse_request(frame(dfine_header(op='rfdetr', size=960, batch=8), b'\0' * 16), {'rfdetr': {640: 8, 960: 4}})
    with pytest.raises(ProtocolError, match='takes size'):
        parse_request(frame(dfine_header(op='rfdetr', size=320), b'\0' * 16))


def test_compact_rfdetr_reads_its_boxes_first_outputs():
    from nvr_ai.protocol import compact
    boxes = np.random.default_rng(1).random((2, 300, 4), dtype=np.float32)
    labels = np.random.default_rng(0).normal(size=(2, 300, 91)).astype(np.float32)
    best, kind, b = compact('rfdetr', [boxes, labels])
    assert np.array_equal(best, labels.max(-1)) and np.array_equal(kind, labels.argmax(-1)) and b is boxes
    req = parse_request(frame(dfine_header(op='rfdetr', size=640, outputs='compact'), b'\0' * (640 * 640 * 4)))
    assert req.compact
