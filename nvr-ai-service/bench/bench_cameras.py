"""How many cameras fit: detector throughput through the running service at batch 1 / 4 / 8, faces off and on.

Each run keeps `--inflight` requests of `batch` pictures open on one connection (as the lab's client does:
one batch on the card, the next already waiting), for `--seconds`, and counts pictures answered per second.
"Faces on" adds, on a second connection, the face work the lab does per camera: one YuNet look and two SFace
reads for every four detector pictures (the evaluation's mix: 4 looks a second, 1 YuNet + 2 SFace a second).
nvidia-smi is sampled meanwhile for the card's busy share.

Then: cameras that fit at 2 and at 4 looks a second with the card at most --budget busy (default 70 %):
    cameras = budget x pictures-per-second-at-full-card / looks-per-second
using the card's measured busy share to scale (when the card is not the limit, the transport is, and the
figure says so). Synthetic pictures; the service must be running (start.ps1). Prints and saves JSON.

    .venv\\Scripts\\python.exe -I bench\\bench_cameras.py [--op rfdetr --size 640 --batches 1,4,8 --seconds 15]
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import numpy as np  # noqa: E402

from nvr_ai.client import Client, read_session  # noqa: E402

FACE_EVERY = 4  # detector pictures per face round (one YuNet + two SFace)


class GpuSampler(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.samples: list[int] = []
        self.stop = threading.Event()
        self.exe = shutil.which('nvidia-smi')

    def run(self):
        while self.exe and not self.stop.is_set():
            try:
                out = subprocess.run([self.exe, '--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'],
                                     capture_output=True, text=True, timeout=3,
                                     creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout
                self.samples.append(int(out.split()[0]))
            except (OSError, subprocess.SubprocessError, ValueError, IndexError):
                pass
            self.stop.wait(0.25)

    def mean(self) -> float | None:
        s = self.samples[2:] or self.samples  # skip the ramp-up
        return round(float(np.mean(s)), 1) if s else None


def pictures(size: int, n: int) -> np.ndarray:
    rng = np.random.default_rng(size + n)
    return rng.integers(0, 256, (n, size, size, 4), dtype=np.uint8)


def faces_load(session: dict, done: threading.Event, det_frames: list[int], counts: dict) -> None:
    """Keeps one face round per FACE_EVERY detector pictures answered."""
    yunet, sface = pictures(640, 1), pictures(112, 1)
    with Client(session['url'], session['token']) as c:
        rounds = 0
        while not done.is_set():
            if rounds * FACE_EVERY >= det_frames[0]:
                time.sleep(0.001)
                continue
            c.infer('yunet', 640, 1, yunet, 'rgba8')
            c.infer('sface', 112, 1, sface, 'rgba8')
            c.infer('sface', 112, 1, sface, 'rgba8')
            rounds += 1
        counts['rounds'] = rounds


def run(session: dict, op: str, size: int, batch: int, faces: bool, seconds: float, inflight: int) -> dict:
    pics = pictures(size, batch)
    header = {'compact': True}
    det_frames = [0]
    done = threading.Event()
    counts: dict = {}
    face_thread = threading.Thread(target=faces_load, args=(session, done, det_frames, counts), daemon=True) if faces else None
    with Client(session['url'], session['token']) as c:
        from nvr_ai.protocol import pack
        ids = iter(range(1, 1 << 40))

        def send():
            c.ws.send(pack({'id': next(ids), 'op': op, 'size': size, 'batch': batch, 'input': 'rgba8',
                            'outputs': 'compact'}, [pics]))
        for _ in range(10):                                    # warm-up
            send()
            c.receive()
        if face_thread:
            face_thread.start()
        gpu = GpuSampler()
        gpu.start()
        lat, infer, together = [], [], []
        start = time.perf_counter()
        sent_at = {}
        for _ in range(inflight):
            sent_at[len(sent_at)] = time.perf_counter()
            send()
        answered = 0
        while time.perf_counter() - start < seconds:
            h, _out = c.receive()
            answered += batch
            det_frames[0] = answered
            infer.append(h['ms']['infer'])
            together.append(h['ms'].get('together', 1))
            lat.append(h['ms']['service'])
            send()
        elapsed = time.perf_counter() - start
        for _ in range(inflight):                              # drain
            c.receive()
        done.set()
        gpu.stop.set()
        if face_thread:
            face_thread.join(10)
    fps = answered / elapsed
    return {'op': op, 'size': size, 'batch': batch, 'faces': faces, 'inflight': inflight,
            'pictures_per_s': round(fps, 1), 'gpu_busy_pct': gpu.mean(),
            'infer_ms_p50': round(float(np.median(infer)), 2), 'infer_ms_per_picture': round(float(np.median(infer)) / batch, 2),
            'service_ms_p50': round(float(np.median(lat)), 1), 'face_rounds_per_s': round(counts.get('rounds', 0) / elapsed, 1),
            'precision': h['ms'].get('precision'), 'seconds': round(elapsed, 1)}


def capacity(r: dict, budget: float) -> dict:
    """Cameras at 2 and 4 looks a second within the busy budget, scaled by the measured busy share."""
    busy = (r['gpu_busy_pct'] or 100) / 100
    full_card_fps = r['pictures_per_s'] / max(busy, 1e-3)    # what the card would do at 100 % busy
    usable = min(full_card_fps * budget, r['pictures_per_s'])  # never more than the transport delivered
    limit = 'card' if full_card_fps * budget <= r['pictures_per_s'] else 'transport'
    return {'cameras_at_2_looks': int(usable // 2), 'cameras_at_4_looks': int(usable // 4), 'limited_by': limit}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--op', default='rfdetr')
    ap.add_argument('--size', type=int, default=640)
    ap.add_argument('--batches', default='1,4,8')
    ap.add_argument('--seconds', type=float, default=15)
    ap.add_argument('--inflight', type=int, default=2)
    ap.add_argument('--budget', type=float, default=0.7)
    ap.add_argument('--out', default=str(Path(__file__).with_name('results-cameras.json')))
    args = ap.parse_args()
    session = read_session()
    results = []
    for batch in (int(b) for b in args.batches.split(',')):
        for faces in (False, True):
            r = run(session, args.op, args.size, batch, faces, args.seconds, args.inflight)
            r.update(capacity(r, args.budget))
            results.append(r)
            print(json.dumps(r), flush=True)
    out = Path(args.out)
    old = json.loads(out.read_text()) if out.exists() else []
    out.write_text(json.dumps(old + results, indent=1))


if __name__ == '__main__':
    main()
