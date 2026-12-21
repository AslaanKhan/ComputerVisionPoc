"""Starting and stopping the whole service: logging, the token file, engines, the server, shutdown."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import signal
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path

from .config import Config
from .engines import Engines
from .server import PATH, Service

log = logging.getLogger('nvr_ai')

SESSION_FILE = 'session.json'   # port and token for the lab dev server; exists only while the service runs
STOP_FILE = 'stop.request'      # stop.ps1 creates it; the service notices within a second and stops cleanly
LOG_BYTES = 5 * 1024 * 1024
LOG_KEEP = 5


def setup_logging(log_dir: Path, console: bool = True) -> None:
    """service.log, rotated at 5 MB, five kept. Only request facts are logged, never pictures or results."""
    log_dir.mkdir(parents=True, exist_ok=True)
    fmt = logging.Formatter('%(asctime)s %(levelname)s %(name)s: %(message)s')
    handler = RotatingFileHandler(log_dir / 'service.log', maxBytes=LOG_BYTES, backupCount=LOG_KEEP, encoding='utf-8')
    handler.setFormatter(fmt)
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.addHandler(handler)
    if console:
        stream = logging.StreamHandler()
        stream.setFormatter(fmt)
        root.addHandler(stream)
    logging.getLogger('websockets').setLevel(logging.WARNING)


def write_session(run_dir: Path, port: int, token: str) -> Path:
    """The token file, written atomically. Only this Windows user can read the folder it is in."""
    run_dir.mkdir(parents=True, exist_ok=True)
    path = run_dir / SESSION_FILE
    tmp = path.with_suffix('.tmp')
    body = {'url': f'ws://127.0.0.1:{port}{PATH}', 'port': port, 'token': token, 'pid': os.getpid(),
            'startedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z')}
    tmp.write_text(json.dumps(body), encoding='utf-8')
    os.replace(tmp, path)
    return path


async def run(cfg: Config) -> int:
    token = cfg.token or secrets.token_urlsafe(32)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()

    def on_signal(signum, _frame):
        log.info('signal %s: stopping', signum)
        loop.call_soon_threadsafe(stop.set)

    for name in ('SIGINT', 'SIGTERM', 'SIGBREAK'):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), on_signal)

    stop_file = cfg.run_dir / STOP_FILE
    stop_file.unlink(missing_ok=True)
    engines = Engines(cfg)
    service = Service(cfg, engines, token)
    try:
        await service.start()
    except OSError as err:
        log.error('cannot listen on 127.0.0.1:%d (%s); is the service already running?', cfg.port, err)
        return 2
    session = write_session(cfg.run_dir, service.port, token)
    if cfg.build_on_start:
        engines.start()
    else:
        engines.check_models()
    log.info('started (pid %d); %d engine shapes planned; cache %s', os.getpid(), len(engines.slots), cfg.cache_dir)
    try:
        while not stop.is_set():
            if stop_file.exists():
                log.info('stop requested')
                break
            try:
                await asyncio.wait_for(stop.wait(), 1.0)
            except TimeoutError:
                pass
    finally:
        session.unlink(missing_ok=True)
        stop_file.unlink(missing_ok=True)
        await service.stop()
        building = [k for k, s in engines.slots.items() if s.state == 'building']
        engines.close()
        log.info('stopped%s', f' (an engine build was cut short: {building})' if building else '')
    return 0
