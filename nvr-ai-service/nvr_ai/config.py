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
    dfine_sizes: tuple[int, ...] = (320, 640)
    dfine_batches: tuple[int, ...] = (1, 2, 3, 4)
    build_on_start: bool = True
    max_connections: int = 4
    max_inflight: int = 8          # requests one connection may have open at once
    max_queue: int = 32            # pictures waiting per model, all connections together
    hello_timeout_s: float = 5.0
    drain_timeout_s: float = 5.0   # on shutdown, how long open requests may finish
    token: str | None = field(default=None, repr=False)  # tests only; normally a fresh random one per start

    @property
    def host(self) -> str:
        return HOST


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
    sizes = _ints(get('NVR_AI_DFINE_SIZES', '320,640'))
    batches = _ints(get('NVR_AI_DFINE_BATCHES', '1,2,3,4'))
    if not set(sizes) <= {320, 640} or not sizes:
        raise ValueError('NVR_AI_DFINE_SIZES may hold 320 and/or 640')
    if not set(batches) <= {1, 2, 3, 4} or 1 not in batches:
        raise ValueError('NVR_AI_DFINE_BATCHES must hold 1 and may hold 2, 3, 4')
    path = lambda key, default: Path(get(key)).resolve() if get(key) else default  # noqa: E731
    return Config(
        port=port, origins=origins, provider=provider,
        models_dir=path('NVR_AI_MODELS_DIR', ROOT / 'models'), cache_dir=path('NVR_AI_CACHE_DIR', ROOT / 'cache'),
        log_dir=path('NVR_AI_LOG_DIR', ROOT / 'logs'), run_dir=path('NVR_AI_RUN_DIR', ROOT / 'run'),
        dfine_sizes=sizes, dfine_batches=batches, build_on_start=get('NVR_AI_BUILD_ON_START', '1') != '0',
        max_connections=int(get('NVR_AI_MAX_CONNECTIONS', 4)), max_inflight=int(get('NVR_AI_MAX_INFLIGHT', 8)),
        max_queue=int(get('NVR_AI_MAX_QUEUE', 32)),
    )
