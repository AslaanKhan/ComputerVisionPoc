"""The server end to end, with fake engines: who may connect, what happens to bad input, queues, warming up."""
import json
import threading
import time

import numpy as np
import pytest
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect

from conftest import ORIGIN, TOKEN, FakeSession, Running, make_config
from nvr_ai.protocol import MAGIC, pack, read_outputs
from nvr_ai.server import max_message_bytes


def raw_connect(running, origin=ORIGIN, path='/v1', **kw):
    url = running.url.replace('/v1', path)
    return connect(url, origin=origin, compression=None, max_size=None, open_timeout=5, legacy=True, **kw)


def rgba(size, batch=1, value=None, seed=0):
    if value is not None:
        return np.full((batch, size, size, 4), value, np.uint8)
    return np.random.default_rng(seed).integers(0, 256, (batch, size, size, 4), dtype=np.uint8)


# -- who may connect ------------------------------------------------------------------------------------

@pytest.mark.parametrize('origin', [None, 'http://evil.example', 'http://127.0.0.1:9999', 'null'])
def test_other_origins_are_refused_before_the_handshake(fake_service, origin):
    with pytest.raises(InvalidStatus) as err:
        raw_connect(fake_service, origin=origin)
    assert err.value.response.status_code == 403


def test_a_foreign_host_name_is_refused(fake_service):
    with pytest.raises(InvalidStatus) as err:
        raw_connect(fake_service, additional_headers={'Host': 'attacker.example'})
    assert err.value.response.status_code == 403


def test_unknown_path_is_refused(fake_service):
    with pytest.raises(InvalidStatus) as err:
        raw_connect(fake_service, path='/other')
    assert err.value.response.status_code == 404


def test_localhost_origin_is_allowed(fake_service, client_for):
    assert client_for(fake_service, origin='http://localhost:8795').welcome['type'] == 'welcome'


@pytest.mark.parametrize('hello', [
    json.dumps({'type': 'hello', 'token': 'wrong'}),
    json.dumps({'type': 'hello'}),
    json.dumps({'type': 'status'}),
    'not json',
    b'binary first',
])
def test_a_wrong_or_missing_token_closes_the_connection(fake_service, hello):
    ws = raw_connect(fake_service)
    ws.send(hello)
    with pytest.raises(ConnectionClosed) as err:
        ws.recv(timeout=5)
    assert err.value.rcvd.code == 4401


def test_silence_after_connecting_closes_the_connection(fake_service):
    ws = raw_connect(fake_service)
    with pytest.raises(ConnectionClosed) as err:
        ws.recv(timeout=5)
    assert err.value.rcvd.code == 4408


def test_welcome_describes_what_is_offered(fake_service, client_for):
    w = client_for(fake_service).welcome
    assert w['v'] == 1
    assert w['detectors'] == ['rfdetr', 'dfine']
    assert w['ops']['rfdetr']['sizes'] == [640, 960]
    assert w['ops']['rfdetr']['batches']['640'] == [1, 2, 4, 8]
    assert w['ops']['rfdetr']['maxBatch'] == {'640': 8, '960': 1}
    assert w['ops']['rfdetr']['precision']['640x1'] == 'fp32'   # no fp16 engine has passed the gate here
    assert w['ops']['dfine']['sizes'] == [320, 640]
    assert w['ops']['dfine']['batches']['320'] == [1, 4]
    assert w['ops']['yunet']['outputs'][0] == 'cls_8'
    assert set(w['inputs']) == {'f32', 'rgba8', 'rgb8'}


def test_connection_limit(tmp_path, client_for):
    running = Running(make_config(tmp_path, max_connections=2), lambda s, k, e, *_: FakeSession(s, k))
    try:
        client_for(running)
        client_for(running)
        with pytest.raises(InvalidStatus) as err:
            raw_connect(running)
        assert err.value.response.status_code == 503
    finally:
        running.stop()


# -- requests -------------------------------------------------------------------------------------------

@pytest.mark.parametrize('op, size, batch', [('dfine', 320, 1), ('dfine', 640, 4), ('rfdetr', 640, 8), ('rfdetr', 960, 1),
                                             ('yunet', 640, 1), ('sface', 112, 1)])
@pytest.mark.parametrize('encoding', ['rgba8', 'rgb8', 'f32'])
def test_each_op_answers_with_the_model_outputs(fake_service, client_for, op, size, batch, encoding):
    pixels = rgba(size, batch)
    if encoding == 'rgb8':
        pixels = np.ascontiguousarray(pixels[..., :3])
    elif encoding == 'f32':
        pixels = np.random.default_rng(1).random((batch, 3, size, size), dtype=np.float32)
    header, out = client_for(fake_service).infer(op, size, batch, pixels, encoding)
    assert header['ok'] and header['op'] == op
    first = next(iter(out.values()))
    assert first.shape[0] == batch
    if op == 'dfine':
        assert out['logits'].shape == (batch, 300, 366) and out['pred_boxes'].shape == (batch, 300, 4)
    if op == 'rfdetr':
        assert out['dets'].shape == (batch, 300, 4) and out['labels'].shape == (batch, 300, 91)
    if op == 'yunet':
        assert len(out) == 12 and out['kps_8'].shape == (1, 6400, 10)
    if op == 'sface':
        assert out['fc1'].shape == (1, 128)
    assert {'queue', 'infer', 'service'} <= set(header['ms'])


def test_compact_dfine_outputs_hold_what_decode_reads(fake_service, client_for):
    c = client_for(fake_service)
    c.ws.send(pack({'id': 4, 'op': 'dfine', 'size': 320, 'batch': 2, 'input': 'rgba8', 'outputs': 'compact'},
                   [rgba(320, 2)]))
    header, out = read_outputs(c.ws.recv(timeout=5))
    assert [o['name'] for o in header['outputs']] == ['best_logit', 'best_kind', 'pred_boxes']
    assert out['best_logit'].shape == (2, 300) and out['best_kind'].shape == (2, 300)
    assert out['pred_boxes'].shape == (2, 300, 4)
    c.ws.send(pack({'id': 5, 'op': 'sface', 'size': 112, 'input': 'rgba8', 'outputs': 'compact'}, [rgba(112)]))
    assert json.loads(c.ws.recv(timeout=5))['code'] == 'bad_request'


def test_malformed_binary_gets_an_error_and_the_connection_stays_usable(fake_service, client_for):
    c = client_for(fake_service)
    for bad in (b'junk', MAGIC + b'\xff\xff\xff\xff', pack({'id': 5, 'op': 'dfine', 'size': 320, 'input': 'rgba8'}, [b'x'])):
        c.ws.send(bad)
        body = json.loads(c.ws.recv(timeout=5))
        assert body['type'] == 'error' and body['code'] == 'bad_request'
    assert body['id'] == 5
    header, _ = c.infer('sface', 112, 1, rgba(112), 'rgba8')
    assert header['ok']


def test_bad_text_messages_get_errors(fake_service, client_for):
    c = client_for(fake_service)
    for text in ('nope', '[1,2]', json.dumps({'type': 'explode', 'id': 9}), 'x' * 10000):
        c.ws.send(text)
        assert json.loads(c.ws.recv(timeout=5))['code'] == 'bad_request'


def test_too_many_bad_messages_close_the_connection(fake_service, client_for):
    c = client_for(fake_service)
    with pytest.raises(ConnectionClosed) as err:
        for _ in range(60):
            c.ws.send(b'junk')
            c.ws.recv(timeout=5)
    assert err.value.rcvd.code == 1008


def test_a_message_over_the_size_cap_closes_the_connection(fake_service, client_for):
    c = client_for(fake_service)
    c.ws.send(b'\0' * (max_message_bytes(fake_service.cfg) + 1))
    with pytest.raises(ConnectionClosed) as err:
        c.ws.recv(timeout=5)
    assert err.value.rcvd.code == 1009


def test_status_ping_and_warmup(fake_service, client_for):
    c = client_for(fake_service)
    assert c.call({'type': 'ping'})['type'] == 'pong'
    s = c.status()
    assert s['progress'] == {'ready': 11, 'failed': 0, 'total': 11}
    assert s['engines']['dfine_640x1']['state'] == 'ready'
    assert s['engines']['rfdetr_640x8']['precision'] == 'fp32'
    assert {'onnxruntime-gpu', 'tensorrt-cu13-libs'} <= set(s['versions'])
    w = c.call({'type': 'warmup', 'models': ['sface']})
    assert w['queued'] == ['sface_112x1']


# -- warming up, limits, batching, shutdown ----------------------------------------------------------------

def test_requests_for_a_shape_still_building_are_refused_at_once(tmp_path, client_for):
    hold = threading.Event()
    factory = lambda s, k, e, *_: FakeSession(s, k, hold if k == ('dfine', 640, 1) else None)  # noqa: E731
    running = Running(make_config(tmp_path), factory)
    try:
        c = client_for(running)  # the builder is stuck on dfine 640x1 (built first), as on a first start
        t0 = time.perf_counter()
        c.send_infer('dfine', 640, 1, rgba(640), 'rgba8')
        body = json.loads(c.ws.recv(timeout=5))
        assert body['code'] == 'warming_up' and body['id'] == 1
        assert body['state'] in ('building', 'queued') and body['retryAfterMs'] > 0
        assert (time.perf_counter() - t0) < 0.5
    finally:
        hold.set()
        running.stop()


class SlowSession(FakeSession):
    def run(self, names, feeds):
        time.sleep(0.15)
        return super().run(names, feeds)


def test_waiting_dfine_pictures_run_together_and_come_back_to_their_senders(tmp_path, client_for):
    running = Running(make_config(tmp_path), lambda s, k, e, *_: SlowSession(s, k))
    running.wait_ready()
    try:
        c = client_for(running)
        ids = [c.send_infer('dfine', 320, 1, rgba(320, value=v), 'rgba8') for v in (0, 50, 100, 150)]
        got = {}
        for _ in ids:
            header, out = c.receive()
            got[header['id']] = (out['logits'][0, 0, 0], header['ms']['together'])
        for mid, v in zip(ids, (0, 50, 100, 150)):
            assert got[mid][0] == pytest.approx(v / 255, abs=1e-6)  # each sender gets its own picture's answer
        assert max(t for _, t in got.values()) > 1                  # some ran in one batch
        assert running.service.scheduler.stats()['dfine']['merged'] > 0
    finally:
        running.stop()


def test_too_many_open_requests_on_one_connection_are_refused(tmp_path, client_for):
    running = Running(make_config(tmp_path, max_inflight=2), lambda s, k, e, *_: SlowSession(s, k))
    running.wait_ready()
    try:
        c = client_for(running)
        for _ in range(4):
            c.send_infer('sface', 112, 1, rgba(112), 'rgba8')
        replies = [c.ws.recv(timeout=5) for _ in range(4)]
        busy = [json.loads(r) for r in replies if isinstance(r, str)]
        assert busy and all(b['code'] == 'busy' for b in busy)
        assert sum(isinstance(r, bytes) for r in replies) == 2
    finally:
        running.stop()


def test_shutdown_lets_open_requests_finish(tmp_path, client_for):
    running = Running(make_config(tmp_path), lambda s, k, e, *_: SlowSession(s, k))
    running.wait_ready()
    c = client_for(running)
    c.send_infer('sface', 112, 1, rgba(112), 'rgba8')
    time.sleep(0.03)
    stopper = threading.Thread(target=running.stop)
    stopper.start()
    header, _ = read_outputs(c.ws.recv(timeout=5))
    assert header['ok']
    stopper.join(10)
    with pytest.raises(ConnectionClosed) as err:
        c.ws.recv(timeout=5)
    assert err.value.rcvd.code == 1001


# -- RF-DETR: batches across cameras, padding, detectors left out --------------------------------------------

def test_a_batch_without_its_own_engine_runs_padded_and_answers_each_picture(tmp_path, client_for):
    running = Running(make_config(tmp_path), lambda s, k, e, *_: FakeSession(s, k))
    running.wait_ready()
    try:
        c = client_for(running)
        pics = np.stack([np.full((640, 640, 4), v, np.uint8) for v in (10, 60, 200)])
        header, out = c.infer('rfdetr', 640, 3, pics, 'rgba8')
        assert header['ms']['batch'] == 4 and out['dets'].shape == (3, 300, 4)
        means = [float(out['dets'][i, 0, 0]) for i in range(3)]
        assert means[0] < means[1] < means[2]          # each picture its own answer, none of the padding's
    finally:
        running.stop()


def test_pictures_from_several_cameras_share_one_run(tmp_path, client_for):
    running = Running(make_config(tmp_path), lambda s, k, e, *_: SlowSession(s, k))
    running.wait_ready()
    try:
        cams = [client_for(running) for _ in range(3)]
        for i, c in enumerate(cams):                   # three connections (cameras), two pictures each
            c.send_infer('rfdetr', 640, 2, rgba(640, 2, value=40 * (i + 1)), 'rgba8')
        results = [c.receive() for c in cams]
        assert max(h['ms']['together'] for h, _ in results) >= 2
        assert max(h['ms']['batch'] for h, _ in results) in (4, 8)
        for _h, out in results:
            assert out['dets'][0, 0, 0] == out['dets'][1, 0, 0]   # both of its own (equal) pictures
        firsts = [float(out['dets'][0, 0, 0]) for _h, out in results]
        assert firsts[0] < firsts[1] < firsts[2]
    finally:
        running.stop()


def test_a_detector_left_out_is_not_offered(tmp_path, client_for):
    running = Running(make_config(tmp_path, detectors=('rfdetr',)), lambda s, k, e, *_: FakeSession(s, k))
    running.wait_ready()
    try:
        c = client_for(running)
        assert set(c.welcome['ops']) == {'rfdetr', 'yunet', 'sface'}
        c.send_infer('dfine', 640, 1, rgba(640), 'rgba8')
        body = json.loads(c.ws.recv(timeout=5))
        assert body['code'] == 'bad_request' and 'unknown op' in body['message']
    finally:
        running.stop()
