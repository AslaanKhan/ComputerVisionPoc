import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEngineHost, engineEnv, freePorts } from '../src/engine/host.js';
import { createLeftoverEnder } from '../src/engine/leftover.js';

const logger = { info() {}, warn() {}, error() {} };
/** An engine process that answers `behave(message)` to what it is told. */
function fakeFork(behave) {
  const started = [];
  return { started, fork: () => {
    const child = new EventEmitter();
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit')); return true; };
    child.postMessage = (msg) => { child.sent = [...(child.sent ?? []), msg]; setImmediate(() => behave(msg, child, started.length)); };
    started.push(child);
    return child;
  } };
}
const memoryOf = (values = {}) => { const m = new Map(Object.entries(values)); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v) }; };
const host = (over) => createEngineHost({ viewerDir: 'V', dataDir: 'D', ffmpeg: 'F', key: 'K', memory: memoryOf(), endMedia: async () => {}, logger, restartMs: [5], stopMs: 200, startMs: 200, ...over });
const until = async (ok) => { for (let i = 0; i < 100 && !ok(); i += 1) await new Promise((r) => { setTimeout(r, 5); }); assert.ok(ok()); };

test('everything the engine opens is on this PC only, and its secrets go in the message', () => {
  const env = engineEnv({ dataDir: 'D', viewerDir: 'V', ffmpeg: 'F', key: 'K', secret: 'S', mediaPort: 1, rtspPort: 2 });
  assert.equal(env.NVR_APP_HOST, '127.0.0.1');
  assert.equal(env.NVR_APP_AUTOCONNECT_PORT, '0');
  assert.equal(env.NVR_APP_PROXY_STRICT, '1');
  assert.equal(env.NVR_APP_STREAMS_ON_DISK, '0');
});

test('an engine that stops by itself is started again; its leftover video server is ended first', async () => {
  const ended = [];
  const f = fakeFork((msg, child, n) => { if (msg.type === 'start') child.emit('message', { type: 'ready', port: 1, mediaPid: 100 + n }); });
  const h = host({ fork: f.fork, endMedia: async (pid) => { ended.push(pid); } });
  assert.equal(await h.start(), true);
  assert.equal(h.state().running, true);
  f.started[0].emit('exit');
  assert.equal(h.backend(), null);
  await until(() => h.state().running);
  assert.deepEqual(ended, [101]);
});

test('one that cannot start says why and is tried again; stopping ends that', async () => {
  const f = fakeFork((msg, child) => { if (msg.type === 'start') { child.emit('message', { type: 'failed', reason: 'no disk' }); child.emit('exit'); } });
  const h = host({ fork: f.fork });
  assert.equal(await h.start(), false);
  assert.deepEqual(h.state(), { running: false, reason: 'no disk' });
  await until(() => f.started.length >= 2);
  await h.stop();
  const count = f.started.length;
  await new Promise((r) => { setTimeout(r, 40); });
  assert.equal(f.started.length, count);
});

test('closing asks the engine to finish, and ends one that does not answer', async () => {
  const f = fakeFork((msg, child) => { if (msg.type === 'start') child.emit('message', { type: 'ready', port: 1, mediaPid: null }); });
  const h = host({ fork: f.fork });
  await h.start();
  await h.stop();
  assert.ok(f.started[0].sent.some((m) => m.type === 'stop'));
  assert.equal(f.started[0].killed, true);
});

test('a leftover process is ended only when it is our own video server', async () => {
  const killed = [];
  const kill = (pid, signal) => { if (signal === 0) { if (pid === 9) throw new Error('ESRCH'); return; } killed.push(pid); };
  const end = createLeftoverEnder('C:\\App\\go2rtc.exe', { program: async (pid) => (pid === 5 ? 'c:\\app\\GO2RTC.exe' : 'C:\\Other\\bank.exe'), kill });
  await end(5); await end(6); await end(9); await end('x');
  assert.deepEqual(killed, [5]);
});

test('free ports are different ones', async () => {
  const ports = await freePorts(3);
  assert.equal(new Set(ports).size, 3);
});
