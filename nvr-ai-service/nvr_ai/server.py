"""The WebSocket server: who may connect (Host, Origin, token), what they may send, and the answers."""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
from http import HTTPStatus

from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from . import __version__, runtime
from .config import Config
from .engines import Engines
from .models import MODELS, key_name
from .preprocess import to_model_input
from .protocol import COMPACT, INPUTS, MAX_HEADER, VERSION, ProtocolError, compact, error_message, parse_request, result_frame
from .scheduler import Refused, Scheduler

log = logging.getLogger('nvr_ai.server')

PATH = '/v1'
CLOSE_UNAUTHORIZED = 4401
CLOSE_HELLO_TIMEOUT = 4408
MAX_BAD_MESSAGES = 50
MAX_TEXT_BYTES = 8192
THREAD_CONVERT_BYTES = 1 << 20  # pictures bigger than this are converted off the event loop


def max_message_bytes(cfg: Config) -> int:
    """The largest valid request: the biggest detector batch as float32 (eight 640 pictures), plus the header."""
    biggest = max((b * s * s for m in cfg.detectors for s, b in cfg.shapes(m)), default=640 * 640)
    return biggest * 3 * 4 + MAX_HEADER + 64


class Service:
    def __init__(self, cfg: Config, engines: Engines, token: str):
        self.cfg = cfg
        self.engines = engines
        self.scheduler = Scheduler(engines, cfg.max_queue)
        self._token = token.encode()
        self.connections: set[ServerConnection] = set()
        self.accepting = True
        self.inflight = 0
        self.started = time.time()
        self.server = None
        self.port: int | None = None

    # -- lifecycle -------------------------------------------------------------------------------------
    async def start(self) -> None:
        self.scheduler.start()
        self.server = await serve(
            self._handle, self.cfg.host, self.cfg.port, process_request=self._check_request,
            compression=None,                       # pictures do not compress; deflate would only cost time
            max_size=max_message_bytes(self.cfg), max_queue=4, server_header=None,
            ping_interval=20, ping_timeout=20, close_timeout=2,
        )
        self.port = self.server.sockets[0].getsockname()[1]
        log.info('listening on ws://%s:%d%s (origins: %s)', self.cfg.host, self.port, PATH, ', '.join(self.cfg.origins))

    async def stop(self) -> None:
        """Refuse new work, let open requests finish (a few seconds at most), then close everything."""
        self.accepting = False
        deadline = time.monotonic() + self.cfg.drain_timeout_s
        while self.inflight and time.monotonic() < deadline:
            await asyncio.sleep(0.05)
        if self.server:
            self.server.close(close_connections=False)
        await asyncio.gather(*(ws.close(1001, 'service stopping') for ws in list(self.connections)), return_exceptions=True)
        if self.server:
            await self.server.wait_closed()
        await self.scheduler.close()

    # -- who may connect -------------------------------------------------------------------------------
    def _allowed_hosts(self) -> set[str]:
        return {f'127.0.0.1:{self.port}', f'localhost:{self.port}'}

    def _check_request(self, connection: ServerConnection, request):
        headers = request.headers
        hosts, origins = headers.get_all('Host'), headers.get_all('Origin')
        origin = origins[0] if len(origins) == 1 else None   # none, or several: refused
        refuse = None
        if len(hosts) != 1 or hosts[0] not in self._allowed_hosts():
            refuse = (HTTPStatus.FORBIDDEN, 'bad host')       # DNS rebinding: only 127.0.0.1/localhost names
        elif origin not in self.cfg.origins:
            refuse = (HTTPStatus.FORBIDDEN, 'origin not allowed')
        elif request.path != PATH:
            refuse = (HTTPStatus.NOT_FOUND, 'not found')
        elif not self.accepting:
            refuse = (HTTPStatus.SERVICE_UNAVAILABLE, 'stopping')
        elif len(self.connections) >= self.cfg.max_connections:
            refuse = (HTTPStatus.SERVICE_UNAVAILABLE, 'too many connections')
        if refuse:
            log.warning('refused connection: %s (origin %r)', refuse[1], (origin or '')[:100])
            return connection.respond(refuse[0], refuse[1] + '\n')
        return None

    async def _hello(self, ws: ServerConnection) -> bool:
        try:
            first = await asyncio.wait_for(ws.recv(), self.cfg.hello_timeout_s)
        except TimeoutError:
            await ws.close(CLOSE_HELLO_TIMEOUT, 'hello expected')
            return False
        token = None
        if isinstance(first, str) and len(first) <= MAX_TEXT_BYTES:
            try:
                msg = json.loads(first)
                if isinstance(msg, dict) and msg.get('type') == 'hello' and isinstance(msg.get('token'), str):
                    token = msg['token'].encode()
            except json.JSONDecodeError:
                pass
        if token is None or not hmac.compare_digest(token, self._token):
            log.warning('refused connection: bad or missing token')
            await asyncio.sleep(0.2)  # slows guessing a little; the token has 256 bits anyway
            await ws.close(CLOSE_UNAUTHORIZED, 'unauthorized')
            return False
        await ws.send(json.dumps({'type': 'welcome', 'v': VERSION, 'service': __version__, **self._offer()}))
        return True

    def _offer(self) -> dict:
        sizes = self.engines.sizes()
        return {
            'ops': {m: {'sizes': list(sizes[m]),
                        'batches': {s: self.engines.batches(m, s) for s in sizes[m]},
                        'maxBatch': {s: max(self.engines.batches(m, s)) for s in sizes[m]},
                        'precision': {f'{s}x{b}': self.engines.slots[(m, s, b)].precision
                                      for s in sizes[m] for b in self.engines.batches(m, s)},
                        'outputs': list(MODELS[m].outputs)} for m in self.engines.models},
            'detectors': list(self.cfg.detectors),
            'inputs': sorted(INPUTS), 'maxMessageBytes': max_message_bytes(self.cfg),
            'maxInflight': self.cfg.max_inflight, 'progress': self.engines.progress(),
        }

    # -- one connection --------------------------------------------------------------------------------
    async def _handle(self, ws: ServerConnection) -> None:
        if len(self.connections) >= self.cfg.max_connections:
            await ws.close(1013, 'too many connections')
            return
        self.connections.add(ws)
        state = {'open': 0, 'bad': 0}
        tasks: set[asyncio.Task] = set()
        try:
            if not await self._hello(ws):
                return
            async for message in ws:
                if isinstance(message, str):
                    await self._control(ws, message, state)
                elif state['open'] >= self.cfg.max_inflight:
                    await self._send(ws, error_message('busy', 'too many requests open on this connection', retryAfterMs=20))
                else:
                    state['open'] += 1
                    task = asyncio.create_task(self._infer(ws, message, state))
                    tasks.add(task)
                    task.add_done_callback(tasks.discard)
                if state['bad'] > MAX_BAD_MESSAGES:
                    await ws.close(1008, 'too many bad messages')
                    break
        except ConnectionClosed:
            pass
        finally:
            self.connections.discard(ws)
            for task in tasks:
                task.cancel()

    async def _send(self, ws: ServerConnection, data) -> None:
        try:
            await ws.send(data)
        except ConnectionClosed:
            pass

    async def _control(self, ws: ServerConnection, text: str, state: dict) -> None:
        msg = None
        if len(text) <= MAX_TEXT_BYTES:
            try:
                msg = json.loads(text)
            except json.JSONDecodeError:
                pass
        if not isinstance(msg, dict):
            state['bad'] += 1
            await self._send(ws, error_message('bad_request', 'text messages must be a JSON object'))
            return
        mid = msg.get('id') if isinstance(msg.get('id'), int) else None
        kind = msg.get('type')
        if kind == 'ping':
            await self._send(ws, json.dumps({'type': 'pong', 'id': mid}))
        elif kind == 'status':
            facts = await asyncio.to_thread(self.status)  # nvidia-smi and the cache size take a moment
            await self._send(ws, json.dumps({'type': 'status', 'id': mid, **facts}))
        elif kind == 'warmup':
            keys = self._warm_keys(msg.get('models'))
            self.engines.prioritise(keys)
            await self._send(ws, json.dumps({'type': 'warmup', 'id': mid, 'queued': [key_name(k) for k in keys],
                                             'progress': self.engines.progress()}))
        else:
            state['bad'] += 1
            await self._send(ws, error_message('bad_request', 'unknown message type', mid))

    def _warm_keys(self, models) -> list:
        wanted = [m for m in models if m in MODELS] if isinstance(models, list) else list(MODELS)
        return [k for k in self.engines.slots if k[0] in wanted]

    async def _infer(self, ws: ServerConnection, data: bytes, state: dict) -> None:
        received = time.perf_counter()
        self.inflight += 1
        try:
            if not self.accepting:
                raise Refused('shutting_down', 'the service is stopping')
            req = parse_request(data, self.engines.limits())
            if len(data) > THREAD_CONVERT_BYTES:
                x = await asyncio.to_thread(to_model_input, req.op, req.input, req.payload, req.batch, req.size)
            else:
                x = to_model_input(req.op, req.input, req.payload, req.batch, req.size)
            outputs, timing = await self.scheduler.submit(req.op, req.size, req.batch, x)
            timing['service'] = round((time.perf_counter() - received) * 1000, 3)
            names = MODELS[req.op].outputs
            if req.compact:
                names, outputs = COMPACT, compact(req.op, outputs)
            frame = result_frame(req.id, req.op, names, outputs, timing)
            await self._send(ws, frame)
        except ProtocolError as err:
            state['bad'] += 1
            await self._send(ws, error_message(err.code, str(err), err.request_id))
        except Refused as err:
            await self._send(ws, error_message(err.code, str(err), _id_of(data), **err.extra))
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 - one failed run must not end the connection
            log.exception('request failed')
            await self._send(ws, error_message('internal', f'{type(err).__name__}', _id_of(data)))
        finally:
            self.inflight -= 1
            state['open'] -= 1

    def status(self) -> dict:
        cache = self.cfg.cache_dir
        return {
            'service': __version__, 'uptimeS': round(time.time() - self.started), 'provider': self.cfg.provider,
            'versions': runtime.versions(), 'gpu': runtime.gpu_info(), 'progress': self.engines.progress(),
            'allReadyMs': self.engines.all_ready_ms, 'engines': self.engines.status(),
            'queues': self.scheduler.stats(), 'connections': len(self.connections),
            'cache': {'dir': str(cache), 'bytes': runtime.dir_size(cache)},
        }


def _id_of(data: bytes) -> int | None:
    """The request's id for an error reply, when the header can be read at all."""
    try:
        from .protocol import unpack
        rid = unpack(data)[0].get('id')
        return rid if isinstance(rid, int) and not isinstance(rid, bool) else None
    except ProtocolError:
        return None
