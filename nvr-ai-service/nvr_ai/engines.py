"""One ONNX Runtime session (one TensorRT engine) per model input shape, built or loaded in the background.

Engines are cached on disk (cache/engines/<model>_<size>x<batch>/) with a shared TensorRT timing cache
(cache/timing/), so only the first start on a PC pays the build (about 30 s to 3 min per engine).
Until a shape's engine is ready, requests for it are refused at once with "warming_up".
"""
from __future__ import annotations

import hashlib
import logging
import shutil
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import runtime
from .config import Config
from .models import MODELS, ModelSpec, ShapeKey, key_name

log = logging.getLogger('nvr_ai.engines')

SessionFactory = Callable[[ModelSpec, ShapeKey, Path], object]


@dataclass
class Slot:
    key: ShapeKey
    state: str = 'queued'          # queued | building | loading | ready | failed
    session: object | None = None
    providers: list[str] = field(default_factory=list)
    started: float = 0.0
    ready_ms: float | None = None  # how long building or loading took
    from_cache: bool | None = None
    error: str | None = None

    def view(self) -> dict:
        return {'state': self.state, 'providers': self.providers, 'readyMs': self.ready_ms,
                'fromCache': self.from_cache, 'error': self.error,
                'elapsedMs': round((time.perf_counter() - self.started) * 1000) if self.state in ('building', 'loading') else None}


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as fh:
        for block in iter(lambda: fh.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def planned_keys(cfg: Config) -> list[ShapeKey]:
    """Every shape to keep an engine for, most useful first (single pictures, then faces, then batches)."""
    first = [('dfine', s, 1) for s in sorted(cfg.dfine_sizes, reverse=True)]
    faces = [('yunet', 640, 1), ('sface', 112, 1)]
    batches = [('dfine', s, b) for b in sorted(cfg.dfine_batches, reverse=True) if b > 1 for s in sorted(cfg.dfine_sizes)]
    return first + faces + batches


def ort_session_factory(cfg: Config) -> SessionFactory:
    """Real sessions: TensorRT (fp32) with CUDA and CPU behind it for anything TensorRT does not take."""
    timing_dir = cfg.cache_dir / 'timing'

    def make(spec: ModelSpec, key: ShapeKey, engine_dir: Path):
        ort = runtime.ort(cfg.provider)
        _model, size, batch = key
        profile = f'{batch}x3x{size}x{size}' if spec.name == 'dfine' else None
        engine_dir.mkdir(parents=True, exist_ok=True)
        timing_dir.mkdir(parents=True, exist_ok=True)
        options = ort.SessionOptions()
        options.log_severity_level = 3
        provs = runtime.providers(cfg.provider, engine_dir, timing_dir, profile, spec.input_name)
        return ort.InferenceSession(str(cfg.models_dir / spec.file), options, providers=provs)

    return make


class Engines:
    def __init__(self, cfg: Config, factory: SessionFactory | None = None, verify_models: bool = True):
        self.cfg = cfg
        self.verify_models = verify_models
        self.factory = factory or ort_session_factory(cfg)
        self.slots: dict[ShapeKey, Slot] = {k: Slot(k) for k in planned_keys(cfg)}
        self._order: list[ShapeKey] = list(self.slots)
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._bad_models: dict[str, str] = {}
        self.started = time.perf_counter()
        self.all_ready_ms: float | None = None

    # -- facts -----------------------------------------------------------------------------------------
    def sizes(self) -> dict[str, tuple[int, ...]]:
        return {m: tuple(sorted({s for (mm, s, _b) in self.slots if mm == m})) for m in MODELS}

    def batches(self, model: str, size: int) -> list[int]:
        return sorted(b for (m, s, b) in self.slots if m == model and s == size)

    def is_ready(self, key: ShapeKey) -> bool:
        slot = self.slots.get(key)
        return slot is not None and slot.state == 'ready'

    def state(self, key: ShapeKey) -> str:
        slot = self.slots.get(key)
        return slot.state if slot else 'unknown'

    def progress(self) -> dict:
        states = [s.state for s in self.slots.values()]
        return {'ready': states.count('ready'), 'failed': states.count('failed'), 'total': len(states)}

    def status(self) -> dict:
        return {key_name(k): s.view() for k, s in self.slots.items()}

    # -- building --------------------------------------------------------------------------------------
    def check_models(self) -> None:
        """Refuse any model file that is missing or not the exact one the browser uses."""
        if not self.verify_models:
            return
        for spec in MODELS.values():
            path = self.cfg.models_dir / spec.file
            if not path.is_file():
                self._bad_models[spec.name] = f'model file missing: {path.name}'
            elif sha256_of(path) != spec.sha256:
                self._bad_models[spec.name] = f'model file {path.name} does not match its pinned sha256'
        for name, why in self._bad_models.items():
            log.error('%s: %s', name, why)

    def start(self) -> None:
        self.check_models()
        self._thread = threading.Thread(target=self._build_all, name='engine-builder', daemon=True)
        self._thread.start()

    def prioritise(self, keys: list[ShapeKey]) -> None:
        """Build these next (warmup); a failed one is tried again."""
        with self._lock:
            for k in reversed([k for k in keys if k in self.slots]):
                if self.slots[k].state == 'failed':
                    self.slots[k].state, self.slots[k].error = 'queued', None
                if self.slots[k].state == 'queued':
                    self._order.remove(k)
                    self._order.insert(0, k)
        self._wake.set()

    def _next(self) -> ShapeKey | None:
        with self._lock:
            for k in self._order:
                if self.slots[k].state == 'queued':
                    return k
        return None

    def _build_all(self) -> None:
        while not self._stop.is_set():
            key = self._next()
            if key is None:
                if self.all_ready_ms is None and self.progress()['ready'] == len(self.slots):
                    self.all_ready_ms = (time.perf_counter() - self.started) * 1000
                    log.info('all %d engines ready %.1f s after start', len(self.slots), self.all_ready_ms / 1000)
                self._wake.wait(1.0)
                self._wake.clear()
                continue
            self._build(key)

    def engine_dir(self, key: ShapeKey) -> Path:
        return self.cfg.cache_dir / 'engines' / key_name(key)

    def _build(self, key: ShapeKey) -> None:
        slot = self.slots[key]
        spec = MODELS[key[0]]
        if spec.name in self._bad_models:
            slot.state, slot.error = 'failed', self._bad_models[spec.name]
            return
        edir = self.engine_dir(key)
        cached = any(edir.glob('*.engine'))
        slot.state, slot.started, slot.from_cache = ('loading' if cached else 'building'), time.perf_counter(), cached
        log.info('%s: %s engine', key_name(key), 'loading cached' if cached else 'building')
        try:
            session = self._open(spec, key, edir, cached)
            self._warm(session, spec, key)
        except Exception as err:  # noqa: BLE001 - one bad shape must not stop the others
            slot.state, slot.error = 'failed', f'{type(err).__name__}: {str(err)[:300]}'
            log.error('%s: failed: %s', key_name(key), slot.error)
            return
        slot.session, slot.providers = session, list(session.get_providers())
        slot.ready_ms = round((time.perf_counter() - slot.started) * 1000)
        slot.state = 'ready'
        log.info('%s: ready in %.1f s (%s) on %s', key_name(key), slot.ready_ms / 1000,
                 'from cache' if cached else 'built', slot.providers[0])

    def _open(self, spec: ModelSpec, key: ShapeKey, edir: Path, cached: bool):
        try:
            return self.factory(spec, key, edir)
        except Exception:
            if not cached:
                raise
            # A cached engine that no longer loads (driver or TensorRT update, cut-off write): rebuild once.
            log.warning('%s: cached engine did not load; rebuilding', key_name(key))
            shutil.rmtree(edir, ignore_errors=True)
            return self.factory(spec, key, edir)

    def _warm(self, session, spec: ModelSpec, key: ShapeKey) -> None:
        _model, size, batch = key
        session.run(None, {spec.input_name: np.zeros((batch, 3, size, size), dtype=np.float32)})

    # -- running ---------------------------------------------------------------------------------------
    def run(self, key: ShapeKey, x: np.ndarray) -> list[np.ndarray]:
        """Outputs in the model's order (MODELS[...].outputs). Called from the model's worker thread."""
        slot = self.slots[key]
        if slot.state != 'ready':
            raise RuntimeError(f'{key_name(key)} is not ready')
        spec = MODELS[key[0]]
        return slot.session.run(list(spec.outputs), {spec.input_name: x})

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        for slot in self.slots.values():
            slot.session = None
            if slot.state == 'ready':
                slot.state = 'closed'
