"""One ONNX Runtime session (one TensorRT engine) per model input shape, built or loaded in the background.

Engines are cached on disk (cache/engines/<recipe>/<model>_<size>x<batch>/) with a TensorRT timing cache per
recipe (cache/timing/). TensorRT builds each engine on the session's first run (the warm-up run here), so only the
first start on a PC pays the build (about 30 s to 4 min per engine).
Until a shape's engine is ready, requests for it are refused at once with "warming_up".
RF-DETR shapes use an fp16 engine where that engine passed the parity gate (gate.py), else fp32.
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

from . import gate, runtime
from .config import Config
from .models import MODELS, ModelSpec, ShapeKey, key_name

log = logging.getLogger('nvr_ai.engines')

# factory(spec, key, engine_dir, fp16) -> an ONNX Runtime session (tests pass fakes)
SessionFactory = Callable[..., object]
DEFAULT_SIZE = 640  # a detector's everyday size (its engine is built first)


@dataclass
class Slot:
    key: ShapeKey
    precision: str = 'fp32'        # fp32 | fp16 (fp16 only for a gated RF-DETR engine)
    note: str = ''                 # why this precision
    state: str = 'queued'          # queued | building | loading | ready | failed
    session: object | None = None
    providers: list[str] = field(default_factory=list)
    started: float = 0.0
    ready_ms: float | None = None  # how long building or loading took
    from_cache: bool | None = None
    error: str | None = None

    def view(self) -> dict:
        return {'state': self.state, 'precision': self.precision, 'precisionNote': self.note,
                'providers': self.providers, 'readyMs': self.ready_ms,
                'fromCache': self.from_cache, 'error': self.error,
                'elapsedMs': round((time.perf_counter() - self.started) * 1000) if self.state in ('building', 'loading') else None}


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as fh:
        for block in iter(lambda: fh.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def planned_keys(cfg: Config) -> list[ShapeKey]:
    """Every shape to keep an engine for, most useful first: the default detector's single picture, the faces,
    its batches (several cameras at once), then its other size, then the fallback detector."""
    keys: list[ShapeKey] = []
    for i, model in enumerate(cfg.detectors):
        shapes = cfg.shapes(model)
        sizes = sorted({s for s, _b in shapes})
        main = DEFAULT_SIZE if DEFAULT_SIZE in sizes else sizes[0]
        order = [(main, 1), *sorted(((s, b) for s, b in shapes if s == main and b > 1), key=lambda sb: -sb[1])]
        for s in sizes:
            if s != main:
                order += [(s, 1), *sorted(((s2, b) for s2, b in shapes if s2 == s and b > 1), key=lambda sb: -sb[1])]
        model_keys = [(model, s, b) for s, b in order if (s, b) in shapes]
        if i == 0:
            keys += model_keys[:1] + [('yunet', 640, 1), ('sface', 112, 1)] + model_keys[1:]
        else:
            keys += model_keys
    return keys


def ort_session_factory(cfg: Config) -> SessionFactory:
    """Real sessions: TensorRT with CUDA and CPU behind it for anything TensorRT does not take."""

    def make(spec: ModelSpec, key: ShapeKey, engine_dir: Path, fp16: bool = False):
        ort = runtime.ort(cfg.provider)
        timing_dir = cfg.cache_dir / 'timing' / runtime.RECIPES['fp16' if fp16 else 'fp32']
        engine_dir.mkdir(parents=True, exist_ok=True)
        timing_dir.mkdir(parents=True, exist_ok=True)
        options = ort.SessionOptions()
        options.log_severity_level = 3
        provs = runtime.providers(cfg.provider, engine_dir, timing_dir, spec.name, fp16=fp16)
        return ort.InferenceSession(str(cfg.models_dir / spec.file_for(key[1])[0]), options, providers=provs)

    return make


class Engines:
    def __init__(self, cfg: Config, factory: SessionFactory | None = None, verify_models: bool = True):
        self.cfg = cfg
        self.verify_models = verify_models
        self.factory = factory or ort_session_factory(cfg)
        self.slots: dict[ShapeKey, Slot] = {k: Slot(k) for k in planned_keys(cfg)}
        self.models = tuple(dict.fromkeys(k[0] for k in self.slots))
        for key, slot in self.slots.items():  # decided once per start: the welcome says it before engines load
            slot.precision, slot.note = self.choose_precision(key)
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
        return {m: tuple(sorted({s for (mm, s, _b) in self.slots if mm == m})) for m in self.models}

    def batches(self, model: str, size: int) -> list[int]:
        return sorted(b for (m, s, b) in self.slots if m == model and s == size)

    def limits(self) -> dict[str, dict[int, int]]:
        """{model: {size: largest batch}} as requests may ask for them (smaller ones run padded)."""
        return {m: {s: max(self.batches(m, s)) for s in sizes} for m, sizes in self.sizes().items()}

    def fit(self, model: str, size: int, batch: int, ready_only: bool = True) -> int | None:
        """The smallest engine batch that holds `batch` pictures (ready ones only, unless asked); None if none."""
        for b in self.batches(model, size):
            if b >= batch and (not ready_only or self.is_ready((model, size, b))):
                return b
        return None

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
        for model in self.models:
            for file, sha in MODELS[model].all_files():
                path = self.cfg.models_dir / file
                if not path.is_file():
                    self._bad_models[file] = f'model file missing: {path.name}'
                elif sha256_of(path) != sha:
                    self._bad_models[file] = f'model file {path.name} does not match its pinned sha256'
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

    def engine_dir(self, key: ShapeKey, precision: str = 'fp32') -> Path:
        return self.cfg.cache_dir / 'engines' / runtime.RECIPES[precision] / key_name(key)

    def choose_precision(self, key: ShapeKey) -> tuple[str, str]:
        """fp16 only for a gated model (RF-DETR) on TensorRT, and in 'auto' only once that engine passed the gate."""
        spec = MODELS[key[0]]
        if not spec.fp16_gated:
            return 'fp32', 'fp32 only'
        if self.cfg.provider != 'trt':
            return 'fp32', f'{self.cfg.provider} provider'
        if self.cfg.rfdetr_precision != 'auto':
            return self.cfg.rfdetr_precision, 'set by NVR_AI_RFDETR_PRECISION'
        ok, why = gate.passed(self.engine_dir(key, 'fp16'))
        return ('fp16', 'fp16 engine passed the parity gate') if ok else ('fp32', f'fp16 {why}')

    def _build(self, key: ShapeKey) -> None:
        slot = self.slots[key]
        spec = MODELS[key[0]]
        file = spec.file_for(key[1])[0]
        if file in self._bad_models:
            slot.state, slot.error = 'failed', self._bad_models[file]
            return
        edir = self.engine_dir(key, slot.precision)
        cached = any(edir.glob('*.engine'))
        slot.state, slot.started, slot.from_cache = ('loading' if cached else 'building'), time.perf_counter(), cached
        log.info('%s: %s %s engine (%s)', key_name(key), 'loading cached' if cached else 'building', slot.precision, slot.note)
        try:
            session = self._open(spec, key, edir, cached, slot.precision == 'fp16')
            self._warm(session, spec, key)
        except Exception as err:  # noqa: BLE001 - one bad shape must not stop the others
            slot.state, slot.error = 'failed', f'{type(err).__name__}: {str(err)[:300]}'
            log.error('%s: failed: %s', key_name(key), slot.error)
            return
        providers = list(session.get_providers())
        if self.cfg.provider == 'trt' and providers[0] in ('CUDAExecutionProvider', 'CPUExecutionProvider'):
            # ONNX Runtime quietly drops TensorRT when it cannot build (usually: card memory full).
            slot.state, slot.error = 'failed', 'TensorRT could not build this shape (card memory full?); not used'
            log.error('%s: %s', key_name(key), slot.error)
            return
        slot.session, slot.providers = session, providers
        slot.ready_ms = round((time.perf_counter() - slot.started) * 1000)
        slot.state = 'ready'
        log.info('%s: ready in %.1f s (%s, %s) on %s', key_name(key), slot.ready_ms / 1000,
                 'from cache' if cached else 'built', slot.precision, slot.providers[0])

    def _open(self, spec: ModelSpec, key: ShapeKey, edir: Path, cached: bool, fp16: bool):
        try:
            return self.factory(spec, key, edir, fp16)
        except Exception:
            if not cached:
                raise
            # A cached engine that no longer loads (driver or TensorRT update, cut-off write): rebuild once.
            # (A rebuilt fp16 engine no longer matches its gate verdict, so the next start uses fp32 for it.)
            log.warning('%s: cached engine did not load; rebuilding', key_name(key))
            shutil.rmtree(edir, ignore_errors=True)
            return self.factory(spec, key, edir, fp16)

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
