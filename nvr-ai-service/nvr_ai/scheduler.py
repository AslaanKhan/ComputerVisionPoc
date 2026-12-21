"""A queue per model, each with its own worker thread, so faces never wait behind objects (and the reverse).

Detector requests of the same size that are already waiting are run together, up to the largest ready engine
batch (RF-DETR 8, D-FINE 4): pictures from different cameras or connections share one run. A run whose picture
count has no engine of its own is padded to the next one (3 pictures run on the 4-picture engine). Nothing is
held back to wait for company: batching costs no latency.
"""
from __future__ import annotations

import asyncio
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

import numpy as np

from .engines import Engines
from .models import MODELS, ShapeKey

log = logging.getLogger('nvr_ai.scheduler')


class Refused(Exception):
    """A request not taken; `code` is sent back (warming_up, busy, shutting_down)."""

    def __init__(self, code: str, message: str, **extra):
        super().__init__(message)
        self.code = code
        self.extra = extra


@dataclass
class Job:
    size: int
    batch: int
    x: np.ndarray
    future: asyncio.Future
    queued_at: float = field(default_factory=time.perf_counter)


class ModelQueue:
    def __init__(self, model: str, engines: Engines, max_queue: int):
        self.model = model
        self.engines = engines
        self.max_queue = max_queue
        self.spec = MODELS[model]
        self.queue: asyncio.Queue[Job] = asyncio.Queue()
        self.waiting = 0  # pictures queued (not jobs)
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix=f'run-{model}')
        self.task: asyncio.Task | None = None
        self.runs = 0
        self.merged = 0

    def start(self) -> None:
        self.task = asyncio.get_running_loop().create_task(self._work(), name=f'queue-{self.model}')

    def submit(self, size: int, batch: int, x: np.ndarray) -> asyncio.Future:
        if self.engines.fit(self.model, size, batch) is None:
            planned = self.engines.fit(self.model, size, batch, ready_only=False)
            key: ShapeKey = (self.model, size, planned or batch)
            p = self.engines.progress()
            raise Refused('warming_up', f'{self.model} {size}x{batch}: the {size}x{planned} engine is {self.engines.state(key)}',
                          state=self.engines.state(key), ready=p['ready'], total=p['total'], retryAfterMs=2000)
        if self.waiting + batch > self.max_queue:
            raise Refused('busy', f'{self.model} queue is full', retryAfterMs=50)
        job = Job(size, batch, x, asyncio.get_running_loop().create_future())
        self.waiting += batch
        self.queue.put_nowait(job)
        return job.future

    def _gather(self, first: Job) -> list[Job]:
        """`first` plus same-size jobs already waiting, while a ready engine takes them all together."""
        jobs, total = [first], first.batch
        if self.spec.max_batch == 1:
            return jobs
        held = []
        while not self.queue.empty():
            nxt = self.queue.get_nowait()
            if (nxt.size == first.size and total + nxt.batch <= self.spec.max_batch
                    and self.engines.fit(self.model, first.size, total + nxt.batch) is not None):
                jobs.append(nxt)
                total += nxt.batch
            else:
                held.append(nxt)
        for job in held:  # back in their order, ahead of anything newer
            self.queue.put_nowait(job)
        return jobs

    async def _work(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            first = await self.queue.get()
            jobs = self._gather(first)
            live = [j for j in jobs if not j.future.cancelled()]
            self.waiting -= sum(j.batch for j in jobs)
            if not live:
                continue
            x = live[0].x if len(live) == 1 else np.concatenate([j.x for j in live])
            size, count = live[0].size, x.shape[0]
            run_batch = self.engines.fit(self.model, size, count) or count
            if run_batch > count:  # no engine for exactly this many: pad with empty pictures
                x = np.concatenate([x, np.zeros((run_batch - count, *x.shape[1:]), x.dtype)])
            key = (self.model, size, run_batch)
            start = time.perf_counter()
            try:
                outputs = await loop.run_in_executor(self.pool, self.engines.run, key, x)
            except Exception as err:  # noqa: BLE001 - every waiting request gets the failure
                log.error('%s run failed: %s', key, err)
                for j in live:
                    if not j.future.done():
                        j.future.set_exception(err)
                continue
            infer_ms = (time.perf_counter() - start) * 1000
            self.runs += 1
            self.merged += len(live) - 1
            at = 0
            for j in live:
                part = [o[at:at + j.batch] for o in outputs]
                at += j.batch
                if not j.future.done():
                    j.future.set_result((part, {'queue': round((start - j.queued_at) * 1000, 3),
                                                'infer': round(infer_ms, 3), 'together': len(live), 'batch': run_batch,
                                                'precision': self.engines.slots[key].precision}))

    def stats(self) -> dict:
        return {'waiting': self.waiting, 'runs': self.runs, 'merged': self.merged}

    async def close(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        while not self.queue.empty():
            job = self.queue.get_nowait()
            if not job.future.done():
                job.future.set_exception(Refused('shutting_down', 'the service is stopping'))
        self.pool.shutdown(wait=True, cancel_futures=True)


class Scheduler:
    def __init__(self, engines: Engines, max_queue: int):
        self.queues = {m: ModelQueue(m, engines, max_queue) for m in engines.models}

    def start(self) -> None:
        for q in self.queues.values():
            q.start()

    def submit(self, model: str, size: int, batch: int, x: np.ndarray) -> asyncio.Future:
        return self.queues[model].submit(size, batch, x)

    def stats(self) -> dict:
        return {m: q.stats() for m, q in self.queues.items()}

    async def close(self) -> None:
        await asyncio.gather(*(q.close() for q in self.queues.values()))
