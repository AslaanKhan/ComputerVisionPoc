// T3.19 / T3.9 / T3.10, spec §14.4 point 3: media WebSocket and talk upgrades over HTTP, in the real
// Postgres-mode app. Another org's stream, a hidden camera, the main stream without live.hd, someone else's
// play session and another org's talk are refused before the upgrade (401 signed out, 403 no right,
// 404 an X-Nvr-Org out of reach), and a foreign id is refused exactly as an id that exists nowhere.
// An allowed upgrade goes on to the media proxy, whose stand-in has no go2rtc: 503 (live) or 404 (a play
// session that is not open). No device and no go2rtc are reached.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { openLeakApp, FROM_OFFICE } from './helpers/leak-app.js';
import { IPS } from './fixtures/tenancy.js';

let L; let ids;
const who = {};
const PASSED_LIVE = 503;

before(async () => {
  L = await openLeakApp();
  ids = L.world.ids;
  for (const user of ['acme-owner', 'acme-operator', 'acme-contractor', 'acme-viewer', 'beta-owner']) who[user] = await L.signIn(user);
});
after(async () => { await L?.close(); });

/** A raw WebSocket upgrade; resolves with the status the server answers (101 when it upgrades). */
function upgrade(path, { call = null, headers = {} } = {}) {
  const { port } = new URL(L.base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      Host: `127.0.0.1:${port}`, Origin: L.base, ...FROM_OFFICE, ...(call ? { Cookie: call.cookie() } : {}), ...headers } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
}
const live = (pid, stream) => `/media/api/ws?src=nvr_${pid}_${stream}`;
const play = (pid, ch) => `/media/api/ws?src=nvr_${pid}_pb_${ch}_1766383200_abcdef`;
const talk = (pid, ch) => `/api/nvrs/${pid}/talk/${ch}`;

test('signed out: every media and talk upgrade is 401', async () => {
  for (const path of [live('a1000001', 102), play('a1000001', 1), talk('a1000001', 1)]) {
    assert.equal(await upgrade(path), 401, path);
  }
});

test('another org\'s stream, play session or talk is refused as one that exists nowhere; the own one goes on', async () => {
  const owner = who['acme-owner'];
  assert.equal(await upgrade(live('a1000001', 102), { call: owner }), PASSED_LIVE, 'own camera: on to the media proxy');
  const problems = [];
  for (const [label, foreign, nowhere] of [['live', live('b1000001', 102), live('d0d0d0d0', 102)],
    ['main', live('f1000001', 101), live('d0d0d0d0', 101)], ['playback', play('b1000001', 1), play('d0d0d0d0', 1)],
    ['talk', talk('b1000001', 1), talk('d0d0d0d0', 1)]]) {
    const [a, b] = [await upgrade(foreign, { call: owner }), await upgrade(nowhere, { call: owner })];
    if (a !== 403 || b !== 403) problems.push(`${label}: foreign ${a}, nowhere ${b} (want 403 for both)`);
  }
  assert.deepEqual(problems, []);
  assert.equal(await upgrade(live('b1000001', 102), { call: who['beta-owner'] }), PASSED_LIVE, 'Beta\'s own owner goes on');
});

test('an X-Nvr-Org out of reach is 404, whichever stream is asked', async () => {
  for (const orgKey of ['beta', 'solo']) {
    for (const path of [live('a1000001', 102), live('b1000001', 102)]) {
      assert.equal(await upgrade(path, { call: who['acme-owner'], headers: { 'X-Nvr-Org': ids.orgs[orgKey] } }), 404, `${orgKey} ${path}`);
    }
  }
});

test('partial rights: the contractor reaches A2 only; a camera grant reaches its camera\'s sub stream only', async () => {
  const contractor = { call: who['acme-contractor'], headers: { 'X-Forwarded-For': IPS.contractor } };
  assert.equal(await upgrade(live('a2000002', 102), contractor), PASSED_LIVE);
  assert.equal(await upgrade(live('a1000001', 102), contractor), 403, 'A1 is not theirs');

  const grantEnd = (sql) => L.t.admin.query(`update app.grants set valid_until = ${sql} where org_id = $1 and subject_user_id = $2`,
    [ids.orgs.beta, ids.users['acme-viewer']]);
  const guest = { call: who['acme-viewer'], headers: { 'X-Nvr-Org': ids.orgs.beta } };
  await grantEnd("now() + interval '1 hour'");
  try {
    assert.equal(await upgrade(live('b1000001', 102), guest), PASSED_LIVE, 'B1 camera 1, sub stream');
    assert.equal(await upgrade(live('b1000001', 202), guest), 403, 'camera 2 is not shared');
    assert.equal(await upgrade(live('b1000001', 101), guest), 403, 'the main stream needs live.hd (live_only has none)');
    assert.equal(await upgrade(play('b1000001', 1), guest), 403, 'live only: no playback');
    assert.equal(await upgrade(live('b1000001', 102), { ...guest, headers: { ...guest.headers, 'X-Forwarded-For': IPS.other } }), 403,
      'Beta\'s IP list');
  } finally {
    await grantEnd("now() - interval '1 minute'");
  }
  assert.equal(await upgrade(live('b1000001', 102), guest), 403, 'the grant ended');
});

test('a play session is bound to who opened it: others need exports.manage', async () => {
  // The operator holds playback.view on A1 camera 1: opening a play session passes the access check and stops
  // at the media server, which is off here (503 MEDIA_DOWN, before any recorder is asked).
  const opened = await who['acme-operator']('POST', '/api/nvrs/a1000001/playback', { camera: 1, start: '2026-12-22T05:00:00' });
  assert.equal(`${opened.status} ${opened.body?.code}`, '503 MEDIA_DOWN', opened.text);
  // Nobody opened this session: the operator (no exports.manage) is refused; the owner (exports.manage) goes on
  // to the proxy, which answers 404 because the session is not open.
  assert.equal(await upgrade(play('a1000001', 1), { call: who['acme-operator'] }), 403);
  assert.equal(await upgrade(play('a1000001', 1), { call: who['acme-owner'] }), 404);
  assert.ok(!L.deviceCalls.includes('service.playbackSource'), 'no recorder was asked to play anything');
});
