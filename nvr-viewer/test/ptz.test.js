import test from 'node:test';
import assert from 'node:assert/strict';
import { IsapiError } from '../src/isapi/client.js';
import { NO_PTZ, cpplusPtz, cpplusRpcPtz, gatedCpplusPtz, dahuaCode, dahuaPtz, hikvisionPtz, parseHikPtzCaps, PTZ_DRIVERS } from '../src/drivers/ptz.js';
import { createPtzControl } from '../src/ptz-control.js';
import { validatePtzVector } from '../src/web/routes.js';

const NVR_CAP_OFF = `<PTZChannelCap version="1.0"><id min="1" max="32">25</id><enabled opt="true,false">false</enabled><videoInputID>25</videoInputID></PTZChannelCap>`;
const NVR_CAP_ON = NVR_CAP_OFF.replace('>false</enabled>', '>true</enabled>');
const CAMERA_CAP = `<PTZChanelCap><ContinuousPanTiltSpace><XRange><Min>-100</Min><Max>100</Max></XRange></ContinuousPanTiltSpace><ContinuousZoomSpace/></PTZChanelCap>`;

test('Hikvision PTZ capabilities: recorder proxy enabled/disabled, camera spaces', () => {
  assert.deepEqual(parseHikPtzCaps(NVR_CAP_OFF), NO_PTZ);
  assert.deepEqual(parseHikPtzCaps(NVR_CAP_ON), { move: true, zoom: true });
  assert.deepEqual(parseHikPtzCaps(CAMERA_CAP), { move: true, zoom: true });
  assert.deepEqual(parseHikPtzCaps('<ResponseStatus/>'), NO_PTZ);
});

test('Hikvision PTZ: a refused question means "cannot move"; moves go to the path that answered', async () => {
  const calls = [];
  const client = {
    get: async (path) => {
      calls.push(`GET ${path}`);
      if (path.includes('PTZCtrlProxy')) throw new IsapiError('NOT_FOUND', undefined, 404);
      return { body: Buffer.from(CAMERA_CAP) };
    },
    put: async (path, xml) => { calls.push(`PUT ${path} ${xml}`); return { status: 200 }; },
  };
  assert.deepEqual(await hikvisionPtz.capabilities(client, 1), { move: true, zoom: true });
  await hikvisionPtz.move(client, 1, { pan: 1, tilt: -0.5, zoom: 0 });
  assert.match(calls.at(-1), /^PUT \/ISAPI\/PTZCtrl\/channels\/1\/continuous .*<pan>60<\/pan><tilt>-30<\/tilt><zoom>0<\/zoom>/);

  const refusing = { get: async () => { throw new IsapiError('HTTP_ERROR', 'Invalid XML Content', 400); } };
  assert.deepEqual(await hikvisionPtz.capabilities(refusing, 3), NO_PTZ);
  const busy = { get: async () => { throw new IsapiError('HTTP_ERROR', 'busy', 429); } };
  await assert.rejects(hikvisionPtz.capabilities(busy, 3), /busy/, 'a busy recorder is not a "no"');
  const down = { get: async () => { throw new IsapiError('UNREACHABLE'); } };
  await assert.rejects(hikvisionPtz.capabilities(down, 3), /reach/i);
  await assert.rejects(hikvisionPtz.capabilities(client, 0), /does not exist/);
});

test('Dahua direction codes', () => {
  assert.equal(dahuaCode({ pan: 0, tilt: 1, zoom: 0 }), 'Up');
  assert.equal(dahuaCode({ pan: -1, tilt: 0, zoom: 0 }), 'Left');
  assert.equal(dahuaCode({ pan: 1, tilt: -1, zoom: 0 }), 'RightDown');
  assert.equal(dahuaCode({ pan: 0, tilt: 0, zoom: 1 }), 'ZoomTele');
  assert.equal(dahuaCode({ pan: 0, tilt: 0, zoom: -1 }), 'ZoomWide');
  assert.equal(dahuaCode({ pan: 0, tilt: 0, zoom: 0 }), null);
});

test('Dahua CGI PTZ: caps lines, start then stop with the same code', async () => {
  const paths = [];
  const client = {
    get: async (path) => {
      paths.push(path);
      return { body: Buffer.from('caps.Pan=true\r\ncaps.Tile=true\r\ncaps.Zoom=false\r\n') };
    },
  };
  assert.deepEqual(await dahuaPtz.capabilities(client, 2), { move: true, zoom: false });
  await dahuaPtz.move(client, 2, { pan: 0, tilt: 1, zoom: 0 });
  await dahuaPtz.move(client, 2, { pan: 0, tilt: 0, zoom: 0 });
  assert.match(paths[1], /action=start&channel=2&code=Up/);
  assert.match(paths[2], /action=stop&channel=2&code=Up/);
});

test('CP Plus PTZ over RPC (once observed): channels count from 0; an error reply means no PTZ', async () => {
  const sent = [];
  const session = {
    rpc: async (method, params) => {
      sent.push([method, params]);
      if (method === 'ptz.getCurrentProtocolCaps') return params.channel === 0 ? { result: true, params: { caps: { Pan: true, Tile: true, Zoom: true } } } : { error: { code: 268894209 } };
      return { result: true };
    },
  };
  assert.deepEqual(await cpplusRpcPtz.capabilities(session, 1), { move: true, zoom: true });
  assert.deepEqual(await cpplusRpcPtz.capabilities(session, 2), NO_PTZ);
  await cpplusRpcPtz.move(session, 1, { pan: 0, tilt: 0, zoom: 1 });
  await cpplusRpcPtz.move(session, 1, { pan: 0, tilt: 0, zoom: 0 });
  assert.deepEqual(sent.slice(-2).map(([m, p]) => [m, p.channel, p.code]), [['ptz.start', 0, 'ZoomTele'], ['ptz.stop', 0, 'ZoomTele']]);
});

function fakeTimers() {
  const pending = new Map();
  let id = 0;
  return {
    setTimer: (fn) => { id += 1; pending.set(id, fn); return id; },
    clearTimer: (t) => pending.delete(t),
    fire: () => { const fns = [...pending.values()]; pending.clear(); return Promise.all(fns.map((f) => f())); },
    count: () => pending.size,
  };
}

test('PTZ control: asks each camera once, refuses cameras that cannot move, stops by itself', async () => {
  const asked = [];
  const moves = [];
  const service = {
    ptzCapabilities: async (nvr, no) => { asked.push(no); if (no === 3) throw new Error('busy'); return no === 1 ? { move: true, zoom: true } : NO_PTZ; },
    ptzMove: async (nvr, no, v) => { moves.push([no, v.pan, v.tilt, v.zoom]); },
  };
  const timers = fakeTimers();
  const ptz = createPtzControl({ service, sleep: async () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const nvr = { id: 'aaaaaaaa', name: 'NVR', updatedAt: '1' };

  assert.deepEqual(await ptz.capabilities(nvr, [1, 2, 3]), { 1: { move: true, zoom: true }, 2: NO_PTZ, 3: null });
  await ptz.capabilities(nvr, [1, 2]);
  assert.deepEqual(asked, [1, 2, 3], 'answers are remembered');
  await ptz.capabilities(nvr, [3]);
  assert.deepEqual(asked, [1, 2, 3, 3], 'a camera that could not be asked is asked again');

  assert.equal(await ptz.move(nvr, 2, { pan: 1, tilt: 0, zoom: 0 }), false);
  assert.equal(await ptz.move(nvr, 1, { pan: 1, tilt: 0, zoom: 0 }), true);
  assert.equal(await ptz.move(nvr, 1, { pan: 1, tilt: 0, zoom: 0 }), true);
  assert.deepEqual(moves, [[1, 1, 0, 0]], 'a repeated move only keeps it going');
  assert.equal(timers.count(), 1);
  await timers.fire();
  assert.deepEqual(moves.at(-1), [1, 0, 0, 0], 'the camera stops when the browser stops repeating');

  await ptz.capabilities({ ...nvr, updatedAt: '2' }, [1]);
  assert.deepEqual(asked, [1, 2, 3, 3, 1], 'an edited recorder is asked again');
});

test('validatePtzVector accepts -1..1 and refuses anything else', () => {
  assert.deepEqual(validatePtzVector({ pan: 1, tilt: -1 }).value, { pan: 1, tilt: -1, zoom: 0 });
  assert.ok(validatePtzVector({ pan: 2 }).error);
  assert.ok(validatePtzVector({ zoom: '1' }).error);
  assert.ok(validatePtzVector(null).error);
});

test('a temporary failure (5xx, bad answer) is not remembered as "cannot move"', async () => {
  const failing = { get: async () => { throw new IsapiError('HTTP_ERROR', 'Internal error', 500); } };
  await assert.rejects(hikvisionPtz.capabilities(failing, 3), /Internal error/);
  const garbled = { get: async () => { throw new IsapiError('BAD_RESPONSE', 'garbled', undefined); } };
  await assert.rejects(dahuaPtz.capabilities(garbled, 3), /garbled/);
});

test('Hikvision PTZ on a new connection: a refused path falls back to the other one, and is remembered', async () => {
  const puts = [];
  const client = {
    put: async (path) => {
      puts.push(path);
      if (path.includes('PTZCtrlProxy')) throw new IsapiError('NOT_FOUND', undefined, 404);
      return { status: 200 };
    },
  };
  await hikvisionPtz.move(client, 4, { pan: 1, tilt: 0, zoom: 0 });
  await hikvisionPtz.move(client, 4, { pan: 0, tilt: 0, zoom: 0 });
  assert.deepEqual(puts, [
    '/ISAPI/ContentMgmt/PTZCtrlProxy/channels/4/continuous',
    '/ISAPI/PTZCtrl/channels/4/continuous',
    '/ISAPI/PTZCtrl/channels/4/continuous',
  ]);
});

test('Dahua and CP Plus stops are sent even when the connection was replaced mid-move', async () => {
  const paths = [];
  const fresh = { get: async (path) => { paths.push(path); return { body: Buffer.from('OK') }; } };
  await dahuaPtz.move(fresh, 2, { pan: 0, tilt: 0, zoom: 0 }, { pan: -1, tilt: 0, zoom: 0 });
  await dahuaPtz.move(fresh, 2, { pan: 0, tilt: 0, zoom: 0 });
  assert.match(paths[0], /action=stop&channel=2&code=Left/, 'the move being replaced names the stop');
  assert.match(paths[1], /action=stop&channel=2&code=/, 'with nothing known a stop is still sent');

  const sent = [];
  const session = { rpc: async (method, params) => { sent.push([method, params.code]); return { result: true }; } };
  await cpplusRpcPtz.move(session, 1, { pan: 0, tilt: 0, zoom: 0 }, { pan: 0, tilt: 0, zoom: 1 });
  assert.deepEqual(sent, [['ptz.stop', 'ZoomTele']]);
});

test('PTZ control: the stop is given the move it replaces, and never overtakes it', async () => {
  const log = [];
  let release;
  const service = {
    ptzCapabilities: async () => ({ move: true, zoom: true }),
    ptzMove: async (nvr, no, v, previous) => {
      log.push(`start ${v.pan},${v.tilt},${v.zoom} prev=${previous ? previous.pan : 'none'}`);
      if (v.pan === 1) await new Promise((r) => { release = r; });
      log.push(`done ${v.pan}`);
    },
  };
  const timers = fakeTimers();
  const ptz = createPtzControl({ service, sleep: async () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const nvr = { id: 'bbbbbbbb', name: 'NVR', updatedAt: '1' };
  await ptz.capabilities(nvr, [1]);
  const moving = ptz.move(nvr, 1, { pan: 1, tilt: 0, zoom: 0 });
  await new Promise((r) => setImmediate(r));
  const stopping = ptz.stop(nvr, 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ['start 1,0,0 prev=none'], 'the stop waits for the move to be sent');
  release();
  await Promise.all([moving, stopping]);
  assert.deepEqual(log, ['start 1,0,0 prev=none', 'done 1', 'start 0,0,0 prev=1', 'done 0']);
});

test('PTZ control: a failed automatic stop is tried again; a failed move is sent again on the next repeat', async () => {
  let stopFailures = 2;
  let moveFailures = 1;
  const moves = [];
  const service = {
    ptzCapabilities: async () => ({ move: true, zoom: true }),
    ptzMove: async (nvr, no, v) => {
      const isStop = !v.pan && !v.tilt && !v.zoom;
      moves.push(isStop ? 'stop' : 'move');
      if (isStop && stopFailures-- > 0) throw new Error('busy');
      if (!isStop && moveFailures-- > 0) throw new Error('timeout');
    },
  };
  const timers = fakeTimers();
  const warnings = [];
  const ptz = createPtzControl({ service, sleep: async () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer, logger: { warn: (m) => warnings.push(m) } });
  const nvr = { id: 'cccccccc', name: 'NVR', updatedAt: '1' };
  await assert.rejects(ptz.move(nvr, 1, { pan: 1, tilt: 0, zoom: 0 }), /timeout/);
  await ptz.move(nvr, 1, { pan: 1, tilt: 0, zoom: 0 });
  assert.deepEqual(moves, ['move', 'move'], 'the repeat sends the move that failed');
  await timers.fire();
  for (let i = 0; i < 20 && moves.length < 5; i += 1) await new Promise((r) => setImmediate(r)); // retries run after the timer
  assert.deepEqual(moves, ['move', 'move', 'stop', 'stop', 'stop'], 'the stop is tried until it gets through');
  assert.equal(warnings.length, 2);
});

test('CP Plus PTZ is switched off until observed: no RPC is sent, cameras cannot move', async () => {
  const sent = [];
  const session = { rpc: async (method) => { sent.push(method); return { result: true }; } };
  assert.deepEqual(await cpplusPtz.capabilities(session, 1), NO_PTZ);
  await assert.rejects(cpplusPtz.move(session, 1, { pan: 1, tilt: 0, zoom: 0 }), (err) => err.code === 'NOT_SUPPORTED' && /Not available yet/.test(err.message));
  await assert.rejects(cpplusPtz.move(session, 1, { pan: 0, tilt: 0, zoom: 0 }), { code: 'NOT_SUPPORTED' });
  assert.deepEqual(sent, [], 'nothing reaches the recorder');
  assert.equal(PTZ_DRIVERS.cpplus, cpplusPtz);
  assert.equal(gatedCpplusPtz({ ptz: true }), cpplusRpcPtz, 'an observed switch hands over to the RPC driver');
});

test('a CP Plus reached over its web (Dahua) interface gets the same PTZ switch: nothing is moved', async () => {
  const { brandGatedDahuaPtz } = await import('../src/drivers/ptz.js');
  const clientFor = (type) => {
    const paths = [];
    return {
      paths,
      get: async (path) => {
        paths.push(path);
        if (path.includes('getDeviceType')) {
          if (type === null) throw new IsapiError('NOT_FOUND', 'no', 404);
          return { body: Buffer.from(`type=${type}\r\n`) };
        }
        return { body: Buffer.from('caps.Pan=true\r\ncaps.Tile=true\r\ncaps.Zoom=true\r\n') };
      },
    };
  };
  const ptz = brandGatedDahuaPtz();
  for (const type of ['CP-UNR-4K2041-V4', 'CP PLUS UVR-0401E1', 'cp-vnc-ds21zl3-vmd']) {
    const cp = clientFor(type);
    assert.deepEqual(await ptz.capabilities(cp, 1), NO_PTZ, type);
    await assert.rejects(ptz.move(cp, 1, { pan: 1, tilt: 0, zoom: 0 }), (err) => err.code === 'NOT_SUPPORTED' && /Not available yet/.test(err.message));
    assert.ok(cp.paths.every((p) => !p.includes('ptz.cgi')), 'no move reaches a CP Plus');
    assert.equal(cp.paths.filter((p) => p.includes('getDeviceType')).length, 1, 'the brand is asked once per connection');
  }
  const dahua = clientFor('DHI-NVR4104HS-P-4KS2');
  assert.deepEqual(await ptz.capabilities(dahua, 1), { move: true, zoom: true });
  await ptz.move(dahua, 1, { pan: 1, tilt: 0, zoom: 0 });
  assert.ok(dahua.paths.some((p) => p.includes('ptz.cgi?action=start')));
  const unknown = clientFor(null);
  assert.deepEqual(await ptz.capabilities(unknown, 1), { move: true, zoom: true }, 'no brand answer: a Dahua as before');
  assert.equal(brandGatedDahuaPtz({ ptz: true }), dahuaPtz, 'an observed switch lets CP Plus move too');
  assert.notEqual(PTZ_DRIVERS.dahua, dahuaPtz, 'the app uses the gated driver');
});
