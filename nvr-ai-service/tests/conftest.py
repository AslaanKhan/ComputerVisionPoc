"""Test helpers: the real server on a free port, with fake engines (no GPU) unless a test asks for TensorRT."""
from __future__ import annotations

import asyncio
import sys
import threading
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from nvr_ai.config import Config  # noqa: E402
from nvr_ai.engines import Engines  # noqa: E402
from nvr_ai.models import MODELS  # noqa: E402
from nvr_ai.server import Service  # noqa: E402

TOKEN = 'test-token-0123456789abcdef0123456789abcdef'
ORIGIN = 'http://127.0.0.1:8795'


class FakeSession:
    """Shapes like the real models; values derived from the input so tests can tell pictures apart."""

    def __init__(self, spec, key, hold: threading.Event | None = None):
        self.spec, self.key = spec, key
        if hold is not None:
            hold.wait(30)

    def get_providers(self):
        return ['FakeExecutionProvider']

    def run(self, names, feeds):
        names = names or list(self.spec.outputs)
        x = next(iter(feeds.values()))
        b = x.shape[0]
        m = x.reshape(b, -1).mean(1).astype(np.float32)  # one number per picture
        if self.spec.name == 'dfine':
            return [np.broadcast_to(m[:, None, None], (b, 300, 366)).copy(),
                    np.broadcast_to(m[:, None, None], (b, 300, 4)).copy()]
        if self.spec.name == 'rfdetr':
            return [np.broadcast_to(m[:, None, None], (b, 300, 4)).copy(),
                    np.broadcast_to(m[:, None, None], (b, 300, 91)).copy()]
        if self.spec.name == 'sface':
            return [np.broadcast_to(m[:, None], (b, 128)).copy()]
        sizes = {8: 6400, 16: 1600, 32: 400}
        width = {'cls': 1, 'obj': 1, 'bbox': 4, 'kps': 10}
        return [np.full((b, sizes[int(n.split('_')[1])], width[n.split('_')[0]]), m[0], np.float32) for n in names]


class Running:
    """A Service on its own event loop thread."""

    def __init__(self, cfg: Config, factory, verify_models=False):
        self.cfg = cfg
        self.engines = Engines(cfg, factory, verify_models=verify_models)
        self.service = Service(cfg, self.engines, cfg.token)
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.thread.start()
        asyncio.run_coroutine_threadsafe(self.service.start(), self.loop).result(10)
        self.engines.start()
        self.url = f'ws://127.0.0.1:{self.service.port}/v1'

    def wait_ready(self, timeout=60.0, keys=None):
        import time
        end = time.monotonic() + timeout
        want = keys or list(self.engines.slots)
        while time.monotonic() < end:
            if all(self.engines.state(k) in ('ready', 'failed') for k in want):
                return
            time.sleep(0.02)
        raise TimeoutError('engines not ready')

    def stop(self):
        asyncio.run_coroutine_threadsafe(self.service.stop(), self.loop).result(20)
        self.engines.close()
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(5)


def make_config(tmp_path, **over) -> Config:
    base = Config(port=0, token=TOKEN, models_dir=ROOT / 'models', cache_dir=tmp_path / 'cache',
                  log_dir=tmp_path / 'logs', run_dir=tmp_path / 'run', hello_timeout_s=1.0,
                  dfine_batches=(1, 4))  # the tests batch D-FINE too (the default is single pictures)
    return replace(base, **over)


@pytest.fixture
def fake_service(tmp_path):
    running = Running(make_config(tmp_path), lambda spec, key, edir, *_: FakeSession(spec, key))
    running.wait_ready()
    yield running
    running.stop()


@pytest.fixture
def client_for():
    from nvr_ai.client import Client
    made = []

    def make(running, token=TOKEN, origin=ORIGIN):
        c = Client(running.url, token, origin=origin)
        made.append(c)
        return c
    yield make
    for c in made:
        try:
            c.close()
        except Exception:  # noqa: BLE001
            pass


assert set(MODELS) == {'rfdetr', 'dfine', 'yunet', 'sface'}
