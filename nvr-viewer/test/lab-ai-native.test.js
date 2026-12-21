import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNativeClient, frame, NativeUnavailable, readFrame } from '../tools/lab/ai-native.js';

const enc = new TextEncoder();

/** A result frame as the service sends it (nvr-ai-service/nvr_ai/protocol.py pack). */
function serviceFrame(header, arrays) {
  const outputs = [];
  let at = 0;
  for (const a of arrays) {
    at = Math.ceil(at / 8) * 8;
    outputs.push({ ...a.meta, offset: at, bytes: a.data.byteLength });
    at += a.data.byteLength;
  }
  const h = enc.encode(JSON.stringify({ ...header, outputs }));
  const start = Math.ceil((8 + h.length) / 8) * 8;
  const buf = new Uint8Array(start + at);
  buf.set([0x4e, 0x56, 0x41, 0x31]);
  new DataView(buf.buffer).setUint32(4, h.length, true);
  buf.set(h, 8);
  outputs.forEach((o, i) => buf.set(new Uint8Array(arrays[i].data.buffer), start + o.offset));
  return buf.buffer;
}

test('frame puts the header first and the pictures on an 8-byte boundary, one after another', () => {
  const a = new Uint8ClampedArray([1, 2, 3, 4]);
  const b = new Uint8Array([5, 6, 7, 8]);
  const buf = frame({ id: 1, op: 'sface' }, [a, b]);
  assert.deepEqual([...buf.subarray(0, 4)], [0x4e, 0x56, 0x41, 0x31]);
  const len = new DataView(buf.buffer).getUint32(4, true);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(buf.subarray(8, 8 + len))), { id: 1, op: 'sface' });
  const start = Math.ceil((8 + len) / 8) * 8;
  assert.equal(buf.length, start + 8);
  assert.deepEqual([...buf.subarray(start)], [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('readFrame gives each output as a Float32Array view with its dims', () => {
  const buffer = serviceFrame({ id: 9, ok: true }, [
    { meta: { name: 'x', shape: [3] }, data: new Float32Array([1, 2, 3]) },
    { meta: { name: 'y', shape: [1, 2] }, data: new Float32Array([4, 5]) },
  ]);
  const { header, out } = readFrame(buffer);
  assert.equal(header.id, 9);
  assert.deepEqual([...out.x.data], [1, 2, 3]);
  assert.deepEqual(out.y.dims, [1, 2]);
  assert.deepEqual([...out.y.data], [4, 5]);
  assert.throws(() => readFrame(new ArrayBuffer(4)), /not a service frame/);
});

/** A fake service behind a fake WebSocket; `answer(msg, sock)` replies to each request. */
function harness({ sessionStatus = 200, welcome = true, answer, pipeline } = {}) {
  const sockets = [];
  const timers = [];
  let clock = 0;
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }

    send(data) {
      this.sent.push(data);
      if (typeof data === 'string') {
        const msg = JSON.parse(data);
        if (msg.type === 'hello') {
          queueMicrotask(() => {
            if (!welcome || msg.token !== 'tok') { this.close(); return; }
            this.onmessage?.({ data: JSON.stringify({ type: 'welcome', v: 1, progress: { ready: 10, total: 10 },
              ops: { dfine: { batches: { 320: [1, 2, 4], 640: [1] } }, sface: { batches: { 112: [1] } },
                rfdetr: { batches: { 640: [1, 2, 4, 8] } } } }) });
          });
        }
        return;
      }
      const len = new DataView(data.buffer).getUint32(4, true);
      const header = JSON.parse(new TextDecoder().decode(data.subarray(8, 8 + len)));
      queueMicrotask(() => answer?.(header, this));
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }
  const fetchImpl = async (url) => {
    assert.equal(url, '/lab-ai/session');
    return { ok: sessionStatus === 200, json: async () => ({ url: 'ws://127.0.0.1:8797/v1', token: 'tok' }) };
  };
  const client = createNativeClient({
    WebSocketImpl: FakeSocket, fetchImpl, now: () => clock, ...(pipeline ? { pipeline } : {}),
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  /** Runs (and forgets) the first timer set for `ms`. */
  const fire = (ms) => {
    const i = timers.findIndex((t) => t.ms === ms);
    assert.ok(i >= 0, `a ${ms} ms timer is set`);
    timers.splice(i, 1)[0].fn();
  };
  return { client, sockets, timers, fire, advance: (ms) => { clock += ms; } };
}

const sfaceResult = (header, sock) => sock.onmessage({
  data: serviceFrame({ id: header.id, ok: true }, [{ meta: { name: 'fc1', shape: [1, 128] }, data: new Float32Array(128).fill(0.5) }]),
});

test('connects with the token from the lab server and runs what an engine exists for', async () => {
  const h = harness({ answer: sfaceResult });
  assert.equal(await h.client.connect(), true);
  assert.equal(JSON.parse(h.sockets[0].sent[0]).token, 'tok');
  assert.equal(h.client.has('sface', 112, 1), true);
  assert.equal(h.client.has('dfine', 320, 3), true); // no engine of its own: runs padded on the 4-picture one
  assert.equal(h.client.has('dfine', 320, 5), false); // more than the largest engine
  assert.equal(h.client.has('dfine', 640, 2), false);
  assert.equal(h.client.has('dfine', 480, 1), false);
  const { header, out } = await h.client.run('sface', 112, 1, [new Uint8ClampedArray(112 * 112 * 4)]);
  assert.equal(header.ok, true);
  assert.equal(out.fc1.data.length, 128);
  const sent = h.sockets[0].sent[1];
  const len = new DataView(sent.buffer).getUint32(4, true);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(sent.subarray(8, 8 + len))),
    { id: 1, op: 'sface', size: 112, batch: 1, input: 'rgba8' });
  assert.deepEqual(h.client.state(), { connected: true, progress: { ready: 10, total: 10 } });
});

test('asks for compact D-FINE answers when told to', async () => {
  let seen = null;
  const h = harness({ answer: (header, sock) => { seen = header; sfaceResult(header, sock); } });
  await h.client.connect();
  await h.client.run('dfine', 320, 2, [new Uint8Array(4), new Uint8Array(4)], { compact: true });
  assert.equal(seen.outputs, 'compact');
  assert.equal(seen.batch, 2);
});

test('warming up: the request is refused and that shape rests until the service says', async () => {
  const h = harness({
    answer: (header, sock) => sock.onmessage({ data: JSON.stringify({ type: 'error', id: header.id, code: 'warming_up', retryAfterMs: 2000 }) }),
  });
  await h.client.connect();
  await assert.rejects(h.client.run('sface', 112, 1, [new Uint8Array(4)]), (err) => err instanceof NativeUnavailable && err.code === 'warming_up');
  assert.equal(h.client.has('sface', 112, 1), false);
  h.advance(2001);
  assert.equal(h.client.has('sface', 112, 1), true);
});

test('a request with no answer times out, and two in a row drop the connection', async () => {
  const h = harness({ answer: () => {} });
  await h.client.connect();
  for (let i = 0; i < 2; i += 1) {
    const pending = h.client.run('sface', 112, 1, [new Uint8Array(4)]);
    h.fire(3000);
    await assert.rejects(pending, (err) => err.code === 'timeout');
  }
  assert.equal(h.sockets[0].readyState, 3);
  assert.equal(h.client.has('sface', 112, 1), false);
});

test('a lost connection fails what is open and reconnects later, fetching the token again', async () => {
  const h = harness({ answer: () => {} });
  await h.client.connect();
  const pending = h.client.run('sface', 112, 1, [new Uint8Array(4)]);
  h.sockets[0].close();
  await assert.rejects(pending, (err) => err.code === 'closed');
  await assert.rejects(h.client.run('sface', 112, 1, [new Uint8Array(4)]), (err) => err.code === 'unavailable');
  h.fire(2000); // the reconnect
  await new Promise((r) => { setTimeout(r, 10); });
  assert.equal(h.sockets.length, 2);
  assert.equal(h.client.has('sface', 112, 1), true);
});

test('no service: connect says false, and tries again with growing pauses', async () => {
  const h = harness({ sessionStatus: 404 });
  assert.equal(await h.client.connect(), false);
  assert.equal(h.sockets.length, 0);
  h.fire(2000);
  await new Promise((r) => { setTimeout(r, 10); });
  assert.equal(h.timers[0].ms, 4000);
  h.client.close();
  assert.equal(h.timers.length, 0);
});

test('a wrong token (the service closes) counts as no service', async () => {
  const h = harness({ welcome: false });
  assert.equal(await h.client.connect(), false);
  assert.equal(h.client.has('sface', 112, 1), false);
});

/** Answers each rfdetr request later (when `release` is called), with each picture's first byte as its "box". */
function heldRfdetr() {
  const held = [];
  const sent = [];
  const answer = (header, sock) => {
    sent.push(header);
    held.push(() => sock.onmessage({ data: serviceFrame({ id: header.id, ok: true }, [
      { meta: { name: 'pred_boxes', shape: [header.batch, 1, 4] }, data: new Float32Array(header.batch * 4).fill(header.batch) },
    ]) }));
  };
  return { held, sent, answer, release: async () => { held.splice(0).forEach((f) => f()); await new Promise((r) => { setTimeout(r, 0); }); } };
}

test('pictures asked for together go as one batch, the largest engine they fill', async () => {
  const s = heldRfdetr();
  const h = harness({ answer: s.answer });
  await h.client.connect();
  const looks = [1, 2, 3, 4, 5, 6].map(() => h.client.look('rfdetr', 640, new Uint8Array(4), { compact: true }));
  await new Promise((r) => { setTimeout(r, 0); });
  assert.deepEqual(s.sent.map((x) => x.batch), [4, 2]); // 6 pictures: a batch of 4 and one of 2, no padding
  assert.equal(s.sent[0].outputs, 'compact');
  await s.release();
  const got = await Promise.all(looks);
  assert.deepEqual(got.map((g) => g.index), [0, 1, 2, 3, 0, 1]);
  assert.deepEqual(got.map((g) => g.header.id), [2, 2, 2, 2, 3, 3].map((v) => v - 1));
});

test('one batch out while the next fills: pictures asked meanwhile wait and go together', async () => {
  const s = heldRfdetr();
  const h = harness({ answer: s.answer, pipeline: 1 });
  await h.client.connect();
  const first = h.client.look('rfdetr', 640, new Uint8Array(4));
  await new Promise((r) => { setTimeout(r, 0); });
  const later = [1, 2, 3].map(() => h.client.look('rfdetr', 640, new Uint8Array(4)));
  await new Promise((r) => { setTimeout(r, 0); });
  assert.deepEqual(s.sent.map((x) => x.batch), [1]); // the next batch waits for the first
  await s.release();
  assert.deepEqual(s.sent.map((x) => x.batch), [1, 2]); // then the 3 waiting: 2 now, 1 after
  await s.release();
  await s.release();
  assert.deepEqual(s.sent.map((x) => x.batch), [1, 2, 1]);
  await Promise.all([first, ...later]);
});

test('with two batches out (the default) the next one is already queued at the service', async () => {
  const s = heldRfdetr();
  const h = harness({ answer: s.answer });
  await h.client.connect();
  h.client.look('rfdetr', 640, new Uint8Array(4));
  await new Promise((r) => { setTimeout(r, 0); });
  h.client.look('rfdetr', 640, new Uint8Array(4));
  h.client.look('rfdetr', 640, new Uint8Array(4));
  h.client.look('rfdetr', 640, new Uint8Array(4));
  await new Promise((r) => { setTimeout(r, 0); });
  assert.deepEqual(s.sent.map((x) => x.batch), [1, 2]);
  await s.release();
  assert.deepEqual(s.sent.map((x) => x.batch), [1, 2, 1]);
});

test('a refused batch fails each of its pictures, so each falls back to WebGPU', async () => {
  const h = harness({
    answer: (header, sock) => sock.onmessage({ data: JSON.stringify({ type: 'error', id: header.id, code: 'busy', retryAfterMs: 50 }) }),
  });
  await h.client.connect();
  const looks = [1, 2].map(() => h.client.look('rfdetr', 640, new Uint8Array(4)));
  for (const l of looks) await assert.rejects(l, (err) => err instanceof NativeUnavailable && err.code === 'busy');
  assert.equal(h.client.has('rfdetr', 640, 2), false); // that batch size rests for retryAfterMs
  assert.equal(h.client.has('rfdetr', 640, 1), true); // the others do not
  assert.equal(h.client.has('rfdetr', 640, 3), true);
  assert.equal(h.client.has('rfdetr', 480, 1), false);
  await assert.rejects(h.client.look('rfdetr', 480, new Uint8Array(4)), (err) => err.code === 'unavailable');
});
