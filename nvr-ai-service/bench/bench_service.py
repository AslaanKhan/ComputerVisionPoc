"""Latency benchmark, synthetic pictures only.

    python -I bench\\bench_service.py            through the running service (WebSocket round trip, as the browser sees it)
    python -I bench\\bench_service.py --direct   the same engines called in this process (session.run only),
                                                 to compare with the earlier benchmark (gpubench/res_trt.json)
Options: --runs N (default 200), --warm N (default 20), --out FILE.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from dataclasses import replace

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from nvr_ai import config  # noqa: E402
from nvr_ai.models import MODELS  # noqa: E402

CASES = [('dfine', 640, 1), ('dfine', 320, 1), ('dfine', 320, 4), ('dfine', 640, 4), ('yunet', 640, 1), ('sface', 112, 1)]


def stats(times: list[float]) -> dict:
    a = np.array(times)
    return {'mean': round(float(a.mean()), 3), 'p50': round(float(np.percentile(a, 50)), 3),
            'p95': round(float(np.percentile(a, 95)), 3), 'min': round(float(a.min()), 3)}


def picture(op: str, size: int, batch: int, encoding: str) -> np.ndarray:
    rng = np.random.default_rng(1)
    if encoding == 'f32':
        return rng.random((batch, 3, size, size), dtype=np.float32) * (1 if op == 'dfine' else 255)
    return rng.integers(0, 256, (batch, size, size, 4), dtype=np.uint8)


def through_service(runs: int, warm: int) -> dict:
    from nvr_ai.client import Client, read_session
    session = read_session()
    out = {'mode': 'service', 'cases': []}
    with Client(session['url'], session['token']) as c:
        out['status'] = {k: v for k, v in c.status().items() if k in ('versions', 'gpu', 'progress', 'provider')}
        for t in range(20):  # protocol overhead alone
            c.call({'type': 'ping'})
        pings = []
        for _ in range(runs):
            t0 = time.perf_counter()
            c.call({'type': 'ping'})
            pings.append((time.perf_counter() - t0) * 1000)
        out['ping_ms'] = stats(pings)
        for op, size, batch in CASES:
            for encoding in ('rgba8', 'f32'):
                pic = picture(op, size, batch, encoding)
                for _ in range(warm):
                    c.infer(op, size, batch, pic, encoding)
                rtt, infer, service = [], [], []
                for _ in range(runs):
                    t0 = time.perf_counter()
                    header, _ = c.infer(op, size, batch, pic, encoding)
                    rtt.append((time.perf_counter() - t0) * 1000)
                    infer.append(header['ms']['infer'])
                    service.append(header['ms']['service'])
                row = {'model': op, 'size': size, 'batch': batch, 'input': encoding, 'request_bytes': pic.nbytes,
                       'round_trip_ms': stats(rtt), 'infer_ms': stats(infer), 'in_service_ms': stats(service),
                       'per_picture_round_trip_ms': round(float(np.mean(rtt)) / batch, 3)}
                print(json.dumps(row), flush=True)
                out['cases'].append(row)
    return out


def direct(runs: int, warm: int) -> dict:
    from nvr_ai.engines import Engines
    cfg = replace(config.from_env(), build_on_start=True)
    keys = [(op, s, b) for op, s, b in CASES]
    engines = Engines(cfg)
    engines.check_models()
    out = {'mode': 'direct', 'cases': []}
    for key in keys:
        t0 = time.perf_counter()
        engines._build(key)  # noqa: SLF001 - load (or build) just this shape, here
        slot = engines.slots[key]
        if slot.state != 'ready':
            out['cases'].append({'key': key, 'error': slot.error})
            continue
        op, size, batch = key
        x = picture(op, size, batch, 'f32')
        for _ in range(warm):
            engines.run(key, x)
        times = []
        for _ in range(runs):
            t1 = time.perf_counter()
            engines.run(key, x)
            times.append((time.perf_counter() - t1) * 1000)
        row = {'model': op, 'size': size, 'batch': batch, 'load_ms': round((time.perf_counter() - t0) * 1000),
               'from_cache': slot.from_cache, 'providers': slot.providers[:1], **stats(times)}
        print(json.dumps(row), flush=True)
        out['cases'].append(row)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--direct', action='store_true')
    ap.add_argument('--runs', type=int, default=200)
    ap.add_argument('--warm', type=int, default=20)
    ap.add_argument('--out')
    args = ap.parse_args()
    result = direct(args.runs, args.warm) if args.direct else through_service(args.runs, args.warm)
    result['when'] = time.strftime('%Y-%m-%dT%H:%M:%S')
    if args.out:
        with open(args.out, 'w', encoding='utf-8') as fh:
            json.dump(result, fh, indent=1)


if __name__ == '__main__':
    assert set(MODELS) >= {op for op, _s, _b in CASES}
    main()
