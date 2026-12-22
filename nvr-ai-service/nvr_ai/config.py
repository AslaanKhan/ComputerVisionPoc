"""Settings, read once from environment variables (NVR_AI_*). Everything has a safe default."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOST = '127.0.0.1'  # never configurable: this service is for this PC only
DEFAULT_PORT = 8797
DEFAULT_ORIGINS = ('http://127.0.0.1:8795', 'http://localhost:8795')
PROVIDERS = ('trt', 'cuda', 'cpu')
DETECTORS = ('rfdetr', 'dfine')
PRECISIONS = ('auto', 'fp32', 'fp16')
RFDETR_SIZES, RFDETR_MAX_BATCH = (640, 960), 8
RFDETR_960_MAX_BATCH = 1   # 960 batches ran out of the 6 GB card's memory next to the others (2026-12-21)
DFINE_SIZES, DFINE_MAX_BATCH = (320, 640), 4


def _ints(text: str) -> tuple[int, ...]:
    return tuple(sorted({int(p) for p in text.split(',') if p.strip()}))


def _list(text: str) -> tuple[str, ...]:
    return tuple(p.strip() for p in text.split(',') if p.strip())


@dataclass(frozen=True)
class Config:
    port: int = DEFAULT_PORT
    origins: tuple[str, ...] = DEFAULT_ORIGINS
    provider: str = 'trt'
    models_dir: Path = ROOT / 'models'
    cache_dir: Path = ROOT / 'cache'
    log_dir: Path = ROOT / 'logs'
    run_dir: Path = ROOT / 'run'
    detectors: tuple[str, ...] = DETECTORS     # which object detectors get engines; the first is the default
    rfdetr_sizes: tuple[int, ...] = (640, 960)
    rfdetr_batches: tuple[int, ...] = (1, 2, 4, 8)
    rfdetr_precision: str = 'auto'   # auto: fp16 where that engine passed the parity gate, else fp32
    dfine_sizes: tuple[int, ...] = (320, 640)
    dfine_batches: tuple[int, ...] = (1,)     # the fallback detector: single pictures unless asked (memory)
    build_on_start: bool = True
    # One connection per lab page (each page's detection worker has its own). Each connection costs only a
    # socket and a little bookkeeping; the GPU work stays capped by max_queue (pictures waiting per model,
    # all connections together) and max_inflight, and every connection still needs this run's token.
    # 16 covers 4 cameras a page up to 64 cameras, well past the ~16 the browser on this PC can decode.
    max_connections: int = 16
    max_inflight: int = 8          # requests one connection may have open at once
    max_queue: int = 32            # pictures waiting per model, all connections together
    hello_timeout_s: float = 5.0
    drain_timeout_s: float = 5.0   # on shutdown, how long open requests may finish
    token: str | None = field(default=None, repr=False)  # tests only; normally a fresh random one per start

    @property
    def host(self) -> str:
        return HOST

    def shapes(self, model: str) -> list[tuple[int, int]]:
        """(size, batch) of every engine to keep for a detector; [] when that detector is not used."""
        if model not in self.detectors:
            return []
        if model == 'rfdetr':
            return [(s, b) for s in self.rfdetr_sizes for b in self.rfdetr_batches if s < 960 or b <= RFDETR_960_MAX_BATCH]
        return [(s, b) for s in self.dfine_sizes for b in self.dfine_batches]


def _sizes(get, key: str, default: str, allowed: tuple[int, ...]) -> tuple[int, ...]:
    sizes = _ints(get(key, default))
    if not sizes or not set(sizes) <= set(allowed):
        raise ValueError(f'{key} may hold {" and/or ".join(map(str, allowed))}')
    return sizes


def _batches(get, key: str, default: str, most: int) -> tuple[int, ...]:
    batches = _ints(get(key, default))
    if 1 not in batches or not set(batches) <= set(range(1, most + 1)):
        raise ValueError(f'{key} must hold 1 and may hold 2..{most}')
    return batches


MAX_CONNECTIONS = 64   # NVR_AI_MAX_CONNECTIONS may not go past this


def _bounded(get, key: str, default: int, lo: int, hi: int) -> int:
    try:
        value = int(get(key, default))
    except ValueError:
        raise ValueError(f'{key} must be a whole number {lo}..{hi}') from None
    if not lo <= value <= hi:
        raise ValueError(f'{key} must be {lo}..{hi}')
    return value


def from_env(env: dict[str, str] | None = None) -> Config:
    env = os.environ if env is None else env
    get = env.get
    provider = get('NVR_AI_PROVIDER', 'trt').lower()
    if provider not in PROVIDERS:
        raise ValueError(f'NVR_AI_PROVIDER must be one of {PROVIDERS}, not {provider!r}')
    port = int(get('NVR_AI_PORT', DEFAULT_PORT))
    if not 1024 <= port <= 65535:
        raise ValueError('NVR_AI_PORT must be 1024..65535')
    origins = _list(get('NVR_AI_ORIGINS', ','.join(DEFAULT_ORIGINS)))
    for o in origins:
        if not o.startswith(('http://127.0.0.1:', 'http://localhost:', 'http://[::1]:')):
            raise ValueError(f'NVR_AI_ORIGINS may list only this PC\'s own pages, not {o!r}')
    detectors = _list(get('NVR_AI_DETECTORS', ','.join(DETECTORS)))
    if not detectors or not set(detectors) <= set(DETECTORS) or len(set(detectors)) != len(detectors):
        raise ValueError(f'NVR_AI_DETECTORS may list {DETECTORS} (the first is the default)')
    precision = get('NVR_AI_RFDETR_PRECISION', 'auto').lower()
    if precision not in PRECISIONS:
        raise ValueError(f'NVR_AI_RFDETR_PRECISION must be one of {PRECISIONS}')
    rf_sizes = _sizes(get, 'NVR_AI_RFDETR_SIZES', '640,960', RFDETR_SIZES)
    rf_batches = _batches(get, 'NVR_AI_RFDETR_BATCHES', '1,2,4,8', RFDETR_MAX_BATCH)
    sizes = _sizes(get, 'NVR_AI_DFINE_SIZES', '320,640', DFINE_SIZES)
    batches = _batches(get, 'NVR_AI_DFINE_BATCHES', '1', DFINE_MAX_BATCH)
    path = lambda key, default: Path(get(key)).resolve() if get(key) else default  # noqa: E731
    return Config(
        port=port, origins=origins, provider=provider,
        models_dir=path('NVR_AI_MODELS_DIR', ROOT / 'models'), cache_dir=path('NVR_AI_CACHE_DIR', ROOT / 'cache'),
        log_dir=path('NVR_AI_LOG_DIR', ROOT / 'logs'), run_dir=path('NVR_AI_RUN_DIR', ROOT / 'run'),
        detectors=detectors, rfdetr_sizes=rf_sizes, rfdetr_batches=rf_batches, rfdetr_precision=precision,
        dfine_sizes=sizes, dfine_batches=batches, build_on_start=get('NVR_AI_BUILD_ON_START', '1') != '0',
        max_connections=_bounded(get, 'NVR_AI_MAX_CONNECTIONS', 16, 1, MAX_CONNECTIONS), max_inflight=int(get('NVR_AI_MAX_INFLIGHT', 8)),
        max_queue=int(get('NVR_AI_MAX_QUEUE', 32)),
    )
