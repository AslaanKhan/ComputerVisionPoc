// The AI lab is internal: off unless the server sets NVR_APP_LAB=1 (the local lab server says it is
// on for its own pages). /api/status reports it, and the page shows nothing of the lab otherwise.
// No recorder is involved: the store is empty and the media server is faked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createNvrService } from '../src/nvr-service.js';
import { CONFIG, readLabSwitch } from '../src/config.js';
import { withLabOn, STATUS_PATH } from '../tools/lab/status-flag.js';
import { FEATURE, featureOn, featuresFrom, loadFeatures, resetFeatures } from '../public/js/features.js';

const silent = { info() {}, warn() {}, error() {} };
const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

async function statusOf(opts) {
  const store = { get: () => null, list: () => [] };
  const media = { status: () => ({ running: false, reason: '', url: '' }), target: () => null };
  const server = createApp({ store, service: createNvrService({}), media, publicDir: CONFIG.publicDir, logger: silent, ...opts });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/status`);
  return (await res.json()).data;
}

test('NVR_APP_LAB turns the lab on only when it is exactly 1', () => {
  assert.equal(readLabSwitch('1'), true);
  assert.equal(readLabSwitch(' 1 '), true);
  for (const raw of [undefined, '', '0', 'true', 'yes', '2', 'on']) assert.equal(readLabSwitch(raw), false, String(raw));
});

test('the server reports the lab as off by default, and on when it is set', async () => {
  assert.deepEqual((await statusOf({})).lab, { enabled: false });
  assert.deepEqual((await statusOf({ lab: false })).lab, { enabled: false });
  assert.deepEqual((await statusOf({ lab: true })).lab, { enabled: true });
});

test('the lab server turns the lab on in the app status it passes on, and leaves anything else alone', () => {
  assert.equal(STATUS_PATH, '/nvr/api/status');
  const app = JSON.stringify({ success: true, data: { media: { running: true }, lab: { enabled: false } }, error: null });
  assert.deepEqual(JSON.parse(withLabOn(app)), { success: true, data: { media: { running: true }, lab: { enabled: true } }, error: null });
  for (const other of ['', 'not json', '<html>', 'null', '[]', JSON.stringify({ success: false, data: null, error: 'x' }),
    JSON.stringify({ success: true, data: [1] })]) {
    assert.equal(withLabOn(other), other, other);
  }
});

test('the page reads the switch from /api/status; anything unclear is off', () => {
  assert.deepEqual(featuresFrom({ lab: { enabled: true } }), { [FEATURE.AI_LAB]: true });
  for (const status of [null, undefined, {}, { lab: null }, { lab: true }, { lab: { enabled: 'true' } }, { lab: { enabled: 1 } }]) {
    assert.equal(featuresFrom(status)[FEATURE.AI_LAB], false, JSON.stringify(status));
  }
});

test('the page asks the server once, and a failed ask hides the lab', async () => {
  resetFeatures();
  let asks = 0;
  const on = () => { asks += 1; return Promise.resolve({ lab: { enabled: true } }); };
  await loadFeatures(on);
  await loadFeatures(on);
  assert.equal(asks, 1);
  assert.equal(await featureOn(FEATURE.AI_LAB), true);
  assert.equal(await featureOn('no.such.feature'), false);

  resetFeatures();
  await loadFeatures(() => Promise.reject(new Error('offline')));
  assert.equal(await featureOn(FEATURE.AI_LAB), false);
  resetFeatures();
});
