"""A small synchronous client (ctl.py, the benchmark, tests). The browser's client will do the same in JavaScript."""
from __future__ import annotations

import itertools
import json
from pathlib import Path

import numpy as np
from websockets.sync.client import connect

from .app import SESSION_FILE
from .config import DEFAULT_ORIGINS, ROOT
from .protocol import pack, read_outputs


def read_session(run_dir: Path = ROOT / 'run') -> dict:
    return json.loads((run_dir / SESSION_FILE).read_text(encoding='utf-8'))


class ServiceError(RuntimeError):
    def __init__(self, body: dict):
        super().__init__(f"{body.get('code')}: {body.get('message')}")
        self.body = body
        self.code = body.get('code')


class Client:
    def __init__(self, url: str, token: str, origin: str = DEFAULT_ORIGINS[0], max_size: int = 64 * 1024 * 1024):
        self.ws = connect(url, origin=origin, compression=None, max_size=max_size, open_timeout=5, legacy=True)
        self.ws.send(json.dumps({'type': 'hello', 'token': token, 'v': 1}))
        self.welcome = json.loads(self.ws.recv(timeout=5))
        self._ids = itertools.count(1)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self) -> None:
        self.ws.close()

    def call(self, message: dict, timeout: float = 30) -> dict:
        mid = next(self._ids)
        self.ws.send(json.dumps({**message, 'id': mid}))
        body = json.loads(self.ws.recv(timeout=timeout))
        if body.get('type') == 'error':
            raise ServiceError(body)
        return body

    def status(self) -> dict:
        return self.call({'type': 'status'})

    def send_infer(self, op: str, size: int, batch: int, payload: np.ndarray, encoding: str = 'f32') -> int:
        mid = next(self._ids)
        self.ws.send(pack({'id': mid, 'op': op, 'size': size, 'batch': batch, 'input': encoding}, [payload]))
        return mid

    def receive(self, timeout: float = 60) -> tuple[dict, dict[str, np.ndarray]]:
        msg = self.ws.recv(timeout=timeout)
        if isinstance(msg, str):
            raise ServiceError(json.loads(msg))
        return read_outputs(msg)

    def infer(self, op: str, size: int, batch: int, payload: np.ndarray, encoding: str = 'f32', timeout: float = 60):
        self.send_infer(op, size, batch, payload, encoding)
        return self.receive(timeout)
