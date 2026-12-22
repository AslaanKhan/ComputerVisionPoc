// The lab when the AI goes away: requests with time limits, a bounded queue, a worker that is replaced
// when stuck, WebGPU runs that cannot block the runs behind them, and what the lab then says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPause, isStuck, StuckError, withDeadline } from '../public/js/lab/watchdog.js';
import { createRequestQueue, DroppedError } from '../public/js/lab/request-queue.js';
import { createDetector } from '../public/js/lab/detector.js';
import { webgpuModel } from '../public/js/lab/engine-detr.js';
import { aiStatus, SLOW_ANSWER_MS } from '../public/js/lab/ai-status.js';
import { backendOf } from '../public/js/lab/room-scan.js';

const never = () => new Promise(() => {});
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Waits until `cond()` holds (up to 2 s), for steps that go through several timers and messages. */
async function until(cond) {
  for (let i = 0; i < 200 && !cond(); i += 1) await wait(10);
  assert.ok(cond(), 'condition not met in time');
}

/** Fake timers: `run(ms)` fires what is due by then. */
function clockTimers() {
  let now = 0;
  let timers = [];
  let nextId = 1;
  return {
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.push({ id, at: now + ms, fn }); return id; },
    clearTimer: (id) => { timers = timers.filter((t) => t.id !== id); },
    run(ms) {
      now += ms;
      const due = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      due.forEach((t) => t.fn());
    },
  };
}

const bitmap = () => ({ closed: false, close() { this.closed = true; } });

test('withDeadline: the answer when in time, a StuckError when not', async () => {
  assert.equal(await withDeadline(Promise.resolve(7), 50, 'late'), 7);
  await assert.rejects(withDeadline(never(), 20, 'a run never finished'), (err) => isStuck(err) && /never finished/.test(err.message));
  assert.ok(isStuck({ name: 'StuckError', message: 'from a worker' }));
  assert.equal(isStuck(new Error('x')), false);
});

test('createPause: rests after repeated failures, longer each time, and a success resets it', () => {
  const pause = createPause({ failures: 3, firstMs: 1000, maxMs: 3000 });
  assert.equal(pause.failed(0), 0);
  assert.equal(pause.failed(0), 0);
  assert.equal(pause.failed(0), 1000);
  assert.ok(pause.paused(500) && !pause.paused(1000));
  pause.failed(2000); pause.failed(2000);
  assert.equal(pause.failed(2000), 2000);
  pause.failed(5000); pause.failed(5000);
  assert.equal(pause.failed(5000), 3000, 'capped');
  pause.ok();
  assert.equal(pause.paused(5001), false);
  pause.failed(0); pause.failed(0);
  assert.equal(pause.failed(0), 1000, 'back to the first pause');
});

test('request queue: a request with no answer fails with a StuckError in time, and says so', async () => {
  const t = clockTimers();
  const stuck = [];
  const sent = [];
  const q = createRequestQueue({ send: (m) => sent.push(m), timeoutMs: () => 100, onStuck: (type) => stuck.push(type), ...t });
  const p = q.ask({ type: 'detect' });
  assert.equal(sent[0].type, 'detect');
  t.run(99);
  assert.equal(q.inFlight(), 1);
  t.run(1);
  await assert.rejects(p, (err) => err instanceof StuckError);
  assert.deepEqual(stuck, ['detect']);
  assert.equal(q.settle(sent[0].id, true, {}), false, 'a late answer is no longer awaited');
});

test('request queue: at most maxInFlight in the worker; the oldest waiting picture is dropped, the newest kept', async () => {
  const t = clockTimers();
  const sent = [];
  const q = createRequestQueue({ send: (m) => sent.push(m), maxInFlight: 1, maxWaiting: 2, ...t });
  const first = q.ask({ type: 'detect', n: 1 }, [bitmap()]);
  const pics = [2, 3, 4].map(() => bitmap());
  const later = [2, 3, 4].map((n, i) => q.ask({ type: 'detect', n }, [pics[i]]));
  const dropped = await later[0].then(() => null, (err) => err);
  assert.ok(dropped instanceof DroppedError);
  assert.ok(pics[0].closed, 'a dropped picture is freed');
  assert.equal(q.waiting(), 2);
  q.settle(sent[0].id, true, 'one');
  assert.equal(await first, 'one');
  assert.deepEqual(sent.map((m) => m.n), [1, 3], 'the next waiting one goes out when a place is free');
  q.settle(sent[1].id, true, 'three');
  q.settle(sent[2].id, true, 'four');
  assert.deepEqual(await Promise.all(later.slice(1)), ['three', 'four']);
});

test('request queue: failAll fails sent and waiting requests and frees waiting pictures', async () => {
  const q = createRequestQueue({ send: () => {}, maxInFlight: 1, ...clockTimers() });
  const a = q.ask({ type: 'detect' });
  const pic = bitmap();
  const b = q.ask({ type: 'detect' }, [pic]);
  q.failAll(new Error('restarting'));
  await assert.rejects(a, /restarting/);
  await assert.rejects(b, /restarting/);
  assert.ok(pic.closed);
  assert.equal(q.inFlight() + q.waiting(), 0);
});

/** Fake detection workers; `answer(worker, message)` replies (or not). */
function fakeWorkers(answer) {
  const made = [];
  const make = () => {
    const w = {
      posted: [], terminated: false, onmessage: null, onerror: null,
      postMessage(m) { this.posted.push(m); answer(w, m, made.indexOf(w)); },
      terminate() { this.terminated = true; },
      reply(data) { setImmediate(() => this.onmessage?.({ data })); },
    };
    made.push(w);
    return w;
  };
  return { made, make };
}

const readyFor = (m) => ({ type: 'ready', engine: 'graphics card', model: 'RF-DETR', choice: m.choice, note: '' });

test('detector: a worker that stops answering is replaced with the same detector, and the lab carries on', async () => {
  const backends = [];
  const { made, make } = fakeWorkers((w, m, index) => {
    if (m.type === 'init') w.reply(readyFor(m));
    if (m.type === 'scan' && index > 0) w.reply({ type: 'result', id: m.id, detections: [], ms: 1, backend: 'webgpu', serviceUp: false });
  });
  const choice = { model: 'rfdetr', size: 960 };
  const d = await createDetector({ choice, makeWorker: make, answerMs: { scan: 30 }, onBackend: (b) => backends.push(b) });
  assert.equal(d.health().state, 'ok');
  await assert.rejects(d.scan(bitmap(), { evenLight: false, grid: 2 }), (err) => isStuck(err));
  assert.equal(made[0].terminated, true, 'the stuck worker is thrown away');
  assert.equal(d.health().state, 'restarting');
  await assert.rejects(d.scan(bitmap(), { evenLight: false, grid: 2 }), /restarting/, 'nothing is asked of it meanwhile');
  await until(() => d.health().state === 'ok');
  assert.equal(made.length, 2);
  assert.deepEqual(made[1].posted[0], { type: 'init', choice });
  const h = d.health();
  assert.equal(h.state, 'ok');
  assert.equal(h.restarts, 1);
  const answer = await d.scan(bitmap(), { evenLight: false, grid: 2 });
  assert.equal(answer.backend, 'webgpu');
  assert.deepEqual(backends, ['webgpu']);
  assert.equal(d.health().serviceUp, false);
  d.close();
});

test('detector: a worker that says a model run is stuck is replaced at once', async () => {
  const { made, make } = fakeWorkers((w, m) => {
    if (m.type === 'init') w.reply(readyFor(m));
    if (m.type === 'detect') {
      w.reply({ type: 'error', id: m.id, message: 'a WebGPU run did not finish in 15 s' });
      w.reply({ type: 'unhealthy', reason: 'a WebGPU run did not finish in 15 s' });
    }
  });
  const d = await createDetector({ makeWorker: make });
  const p = d.scan(bitmap(), { evenLight: false, grid: 2 }); // scans answer nothing here
  made[0].onmessage({ data: { type: 'unhealthy', reason: 'a WebGPU run did not finish in 15 s' } });
  await assert.rejects(p, (err) => isStuck(err) && /WebGPU run/.test(err.message));
  await until(() => d.health().state === 'ok');
  assert.equal(made.length, 2);
  assert.equal(d.health().state, 'ok');
  d.close();
});

test('detector: a worker stuck again before it ever answered is restarted only after a wait', async () => {
  const { made, make } = fakeWorkers((w, m) => { if (m.type === 'init') w.reply(readyFor(m)); }); // scans never answered
  const d = await createDetector({ makeWorker: make, answerMs: { scan: 20 } });
  await assert.rejects(d.scan(bitmap(), { evenLight: false, grid: 2 }));
  await until(() => d.health().state === 'ok');
  assert.equal(made.length, 2, 'the first restart is at once: the worker had answered before (loading)');
  await assert.rejects(d.scan(bitmap(), { evenLight: false, grid: 2 }), (err) => isStuck(err) && /did not answer/.test(err.message));
  await wait(200);
  assert.equal(made.length, 2, 'stuck again without one answer: the next restart waits');
  assert.match(d.health().reason, /stuck again at once, so the next try is in 2 s/);
  assert.equal(d.health().state, 'restarting');
  d.close();
});

test('detector: a detector chosen later is the one a restart loads', async () => {
  const { made, make } = fakeWorkers((w, m) => {
    if (m.type === 'init') w.reply(readyFor({ choice: null })); // e.g. fell back to MediaPipe: no choice
    if (m.type === 'choose') w.reply({ type: 'result', id: m.id, ready: readyFor({ choice: null }) });
  });
  const d = await createDetector({ choice: { model: 'rfdetr', size: 640 }, makeWorker: make, answerMs: { scan: 20 } });
  await d.choose({ model: 'dfine', size: 640 });
  await assert.rejects(d.scan(bitmap(), { evenLight: false, grid: 2 }));
  await until(() => made.length === 2 && made[1].posted.length > 0);
  assert.deepEqual(made[1].posted[0], { type: 'init', choice: { model: 'dfine', size: 640 } });
  d.close();
});

test('detector: a late answer after a timeout frees its face thumbnails', async () => {
  const { made, make } = fakeWorkers((w, m) => { if (m.type === 'init') w.reply(readyFor(m)); });
  const d = await createDetector({ makeWorker: make, answerMs: { scan: 20 } });
  const p = d.scan(bitmap(), { evenLight: false, grid: 2 });
  const sent = made[0].posted.find((m) => m.type === 'scan');
  await assert.rejects(p);
  await until(() => d.health().state === 'ok');
  const thumb = bitmap();
  made[1].onmessage({ data: { type: 'result', id: 999, faces: [{ thumb }] } });
  assert.ok(thumb.closed, 'an answer nobody waits for has its thumbnails closed');
  assert.ok(sent);
  d.close();
});

/** A fake ONNX Runtime whose session runs `run()`. */
function fakeOrt(run) {
  class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } }
  const session = { inputNames: ['input'], run, release: async () => {} };
  return { Tensor, InferenceSession: { create: async () => session } };
}

const kinds = 91;
const outputs = (b) => ({
  pred_logits: { dims: [b, 1, kinds], data: new Float32Array(b * kinds).fill(-9) },
  pred_boxes: { dims: [b, 1, 4], data: new Float32Array(b * 4) },
  dets: { dims: [b, 1, 4], data: new Float32Array(b * 4) },
  labels: { dims: [b, 1, kinds], data: new Float32Array(b * kinds).fill(-9) },
});

test('WebGPU model: a run that never finishes is abandoned, and the runs behind it fail at once', async () => {
  const pixels = [new Uint8ClampedArray(4 * 4 * 4)];
  const model = await webgpuModel(fakeOrt(never), 'rfdetr', 4, 30);
  const first = model.run(pixels, 4);
  const second = model.run(pixels, 4); // queued behind the stuck one
  await assert.rejects(first, (err) => isStuck(err) && /did not finish/.test(err.message));
  await assert.rejects(second, (err) => isStuck(err));
  assert.match(model.broken(), /did not finish/);
});

test('WebGPU model: runs that finish answer one after another', async () => {
  let runs = 0;
  const model = await webgpuModel(fakeOrt(async () => { runs += 1; return outputs(1); }), 'rfdetr', 4, 1000);
  const pixels = [new Uint8ClampedArray(4 * 4 * 4)];
  const [a, b] = await Promise.all([model.run(pixels, 4), model.run(pixels, 4)]);
  assert.equal(runs, 2);
  assert.deepEqual([a, b], [[[]], [[]]]);
  assert.equal(model.broken(), '');
});

test('room scans report which backend answered their looks', () => {
  assert.equal(backendOf(['tensorrt', 'tensorrt']), 'tensorrt');
  assert.equal(backendOf(['webgpu']), 'webgpu');
  assert.equal(backendOf(['tensorrt', 'webgpu']), 'mixed');
  assert.equal(backendOf([undefined]), undefined, 'MediaPipe says nothing');
});

test('aiStatus: a lab whose AI is away or stuck says so instead of looking busy', () => {
  const base = { state: 'ok', backend: 'tensorrt', serviceUp: true, reason: '', waitingMs: 0, restarts: 0 };
  const of = (health, state = 'ready') => aiStatus({ state, health });
  assert.deepEqual(of(base), { level: 'ok', text: 'TensorRT service' });
  assert.deepEqual(of({ ...base, backend: 'webgpu', serviceUp: false }), { level: 'degraded', text: 'AI service unreachable, retrying; using WebGPU' });
  assert.equal(of({ ...base, backend: 'webgpu', serviceUp: null }).level, 'ok', 'WebGPU where there is no service is normal');
  assert.equal(of({ ...base, waitingMs: SLOW_ANSWER_MS + 2000 }).text, 'no answer from the AI for 7 s');
  assert.equal(of({ ...base, waitingMs: SLOW_ANSWER_MS }).level, 'down');
  assert.match(of({ ...base, state: 'restarting', reason: 'no answer to a detect request in 12 s' }).text, /restarting it/);
  assert.equal(of(null, 'loading').level, 'loading');
  assert.equal(aiStatus({ state: 'failed', note: 'no WebGPU' }).text, 'no WebGPU');
});
