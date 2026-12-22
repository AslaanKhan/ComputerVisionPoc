// Live alerts and talk through the ISUP gateway: fakes on loopback only (a fake gateway and a
// fake recorder's ISAPI documents). Nothing here reaches a real recorder or gateway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEventFeed, createSseParser } from '../src/alerts/event-feed.js';
import { CENTER_NOTIFICATION, hasCenter, parseTriggerList, withCenter } from '../src/alerts/triggers.js';
import { createAlertSettings } from '../src/alerts/alert-settings.js';
import { createLiveAlerts } from '../src/alerts/live-alerts.js';
import { createAlertHub } from '../src/alerts/alert-hub.js';
import { createAlerts } from '../src/alerts/index.js';
import { validateAlertTypes } from '../src/alerts/alert-types.js';
import { readWsUrl } from '../src/config.js';
import { CENTER, fakeTriggers, NS } from './helpers/alert-fakes.js';

const tempFile = async (name) => path.join(await mkdtemp(path.join(tmpdir(), 'nvr-alerts-')), name);

test('the gateway\'s event stream is split into messages; comments and keep-alives are skipped', () => {
  const got = [];
  const feed = createSseParser((m) => got.push(m));
  feed(': keepalive\n\nevent: alarm\nid: 12\ndata: {"seq":12,');
  feed('"type":"motion"}\r\n\r\ndata: a\ndata: b\n\n');
  assert.deepEqual(got, [{ event: 'alarm', id: '12', data: '{"seq":12,"type":"motion"}' }, { event: 'message', id: '', data: 'a\nb' }]);
  assert.deepEqual(validateAlertTypes(['motion', 'motion']).value, ['motion']);
  assert.match(validateAlertTypes(['fire']).error, /Unknown/);
  assert.equal(readWsUrl('ws://isup-gateway:8082'), 'ws://isup-gateway:8082');
  assert.equal(readWsUrl('http://x'), '');
});

test('the event feed asks for new events only at first, keeps the last number and picks up from it after a break', async () => {
  const seen = [];
  let connections = 0;
  const gateway = http.createServer((req, res) => {
    if (new URL(req.url, 'http://x').pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ events: [], latest: 7, next: 7, missed: false }));
      return;
    }
    connections += 1;
    seen.push([req.headers.authorization, new URL(req.url, 'http://x').searchParams.get('since')]);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (connections === 1) res.end(`event: alarm\nid: 7\ndata: ${JSON.stringify({ seq: 7, type: 'motion', deviceId: 'J1' })}\n\n`);
    else res.write(': keepalive\n\n');
  });
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const events = [];
  const feed = createEventFeed({ url: `http://127.0.0.1:${gateway.address().port}/events/stream`, token: 'gw-token', onEvent: (e) => events.push(e) });
  feed.start();
  try {
    const end = Date.now() + 5000;
    while (connections < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events.map((e) => e.seq), [7]);
    assert.deepEqual(seen, [['Bearer gw-token', null], ['Bearer gw-token', '7']], 'no since at first: old events are not replayed');
    assert.equal(feed.lastSeq(), 7);
  } finally {
    feed.stop();
    gateway.closeAllConnections();
    await new Promise((r) => gateway.close(r));
  }
});

test('triggers: which kinds notify the centre, and the centre notification added in the documented form', () => {
  const { docs } = fakeTriggers();
  const list = parseTriggerList(`<EventTriggerList ${NS}>${[...docs.values()].join('')}</EventTriggerList>`);
  assert.deepEqual(list.map((t) => [t.id, t.kind, t.channel, t.center]), [
    ['VMD-1', 'motion', 1, false], ['VMD-2', 'motion', 2, false], ['videoloss-1', 'videoLoss', 1, true], ['diskfull', 'disk', null, false]]);
  assert.equal(withCenter(docs.get('VMD-1')), docs.get('VMD-1').replace('</EventTriggerNotificationList>', `${CENTER_NOTIFICATION}</EventTriggerNotificationList>`));
  assert.equal(withCenter(docs.get('VMD-2')), docs.get('VMD-2').replace('<EventTriggerNotificationList/>', CENTER));
  assert.equal(withCenter(docs.get('diskfull')), docs.get('diskfull').replace('</EventTrigger>', `${CENTER}</EventTrigger>`));
  assert.ok(hasCenter(withCenter(docs.get('VMD-1'))));
  assert.equal(hasCenter(docs.get('VMD-1')), false);
});

test('Live alerts on: triggers read and kept first, only the centre added, read back; off puts them back', async () => {
  // Arrange
  const fake = fakeTriggers();
  const file = await tempFile('live-alerts.json');
  const settings = await createAlertSettings(file);
  const live = createLiveAlerts({ settings, now: () => 1000 });
  const nvr = { id: 'c0ffee01' };
  const originals = new Map(fake.docs);
  // Act
  const on = await live.enable(nvr, fake.client, ['motion', 'videoLoss']);
  // Assert
  assert.equal(on.enabled, true);
  assert.deepEqual(on.results.map((r) => [r.trigger, r.status]), [['VMD-1', 'added'], ['VMD-2', 'added'], ['videoloss-1', 'already']]);
  assert.deepEqual(fake.calls[0], ['GET', '/ISAPI/Event/triggers'], 'the whole list is read first');
  const puts = fake.calls.filter(([m]) => m === 'PUT');
  assert.deepEqual(puts.map((p) => p[1]), ['/ISAPI/Event/triggers/VMD-1', '/ISAPI/Event/triggers/VMD-2']);
  assert.equal(puts[0][2], withCenter(originals.get('VMD-1')));
  assert.ok(!fake.calls.some(([m, p]) => m === 'PUT' && /diskfull|videoloss/.test(p)), 'other triggers untouched');
  const saved = JSON.parse(await readFile(file, 'utf8'))[nvr.id];
  assert.match(saved.backup.list, /EventTriggerList/);
  assert.equal(saved.backup.triggers['VMD-1'], originals.get('VMD-1'));
  assert.deepEqual(saved.changed, ['VMD-1', 'VMD-2']);

  const off = await live.disable(nvr, fake.client);
  assert.deepEqual(off.results.map((r) => [r.trigger, r.status]), [['VMD-1', 'restored'], ['VMD-2', 'restored']]);
  assert.equal(fake.docs.get('VMD-1'), originals.get('VMD-1'));
  assert.equal(fake.docs.get('videoloss-1'), originals.get('videoloss-1'), 'one that already notified stays as it was');
  assert.deepEqual(settings.get(nvr.id), { enabled: false, types: [], changed: [], backup: null });
});

test('Live alerts: a trigger the recorder does not keep is put back and not counted', async () => {
  const fake = fakeTriggers({ ignore: new Set(['VMD-2']) });
  const live = createLiveAlerts({ settings: await createAlertSettings(await tempFile('a.json')) });
  const on = await live.enable({ id: 'c0ffee01' }, fake.client, ['motion']);
  assert.deepEqual(on.results.map((r) => r.status), ['added', 'not-kept']);
  await assert.rejects(live.enable({ id: 'c0ffee01' }, fake.client, ['intrusion']), /no event triggers/);
});

test('alerts reach pages only for recorders that opted in, and only the chosen kinds', async () => {
  const recorders = [{ id: 'aaaaaaaa', name: 'Shop', registrationId: 'J1' }, { id: 'bbbbbbbb', name: 'Depot', registrationId: 'J2' }];
  const hub = createAlertHub({ recorders: () => recorders, enabled: () => new Map([['aaaaaaaa', new Set(['motion'])]]), isIsup: () => true });
  const got = [];
  const unsubscribe = hub.subscribe((a) => got.push(a));
  assert.equal(await hub.push({ seq: 1, deviceId: 'J2', type: 'motion', state: 'start', channel: 3 }), null, 'not opted in');
  assert.equal(await hub.push({ seq: 2, deviceId: 'J1', type: 'videoLoss', state: 'start', channel: 3 }), null, 'kind not chosen');
  const alert = await hub.push({ seq: 3, deviceId: 'J1', type: 'motion', state: 'start', channel: 3, deviceTime: '2026-12-21T10:15:00+05:30', receivedAt: 5 });
  assert.deepEqual(alert, { id: '3-aaaaaaaa', nvrId: 'aaaaaaaa', recorder: 'Shop', cameraNo: 3, kind: 'motion', label: 'Motion', state: 'start', time: '2026-12-21T10:15:00+05:30', receivedAt: 5 });
  assert.deepEqual(got, [alert]);
  unsubscribe();
  assert.equal(hub.recent().length, 1);
});

/** A fake gateway's talk socket: answers the handshake when the token is right, then echoes. */
async function fakeTalkGateway(token) {
  const requests = [];
  const server = net.createServer((socket) => {
    socket.once('data', (chunk) => {
      const text = chunk.toString('latin1');
      requests.push(text);
      if (!text.includes(`Authorization: Bearer ${token}`)) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
      const key = /Sec-WebSocket-Key: (\S+)/.exec(text)[1];
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on('data', (d) => socket.write(d));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, requests, url: `ws://127.0.0.1:${server.address().port}` };
}

test('routes: overview, opt-in with a confirmation, the alert stream, and talk relayed with the token kept on the server', async () => {
  const { createApp } = await import('../src/app.js');
  const { createStore } = await import('../src/store.js');
  const { CONFIG } = await import('../src/config.js');
  const talkGateway = await fakeTalkGateway('gw-token');
  const fake = fakeTriggers();
  const store = await createStore(await tempFile('nvrs.json'));
  const nvr = await store.add({ name: 'Shop', vendor: 'hikvision', host: '', registrationId: 'J1', httpPort: 80, rtspPort: 554, useHttps: false, username: '', password: '' });
  const isup = {
    enabled: true,
    features: async () => ({ playback: true, events: true, talk: true }),
    eventsAccess: () => ({ url: 'http://127.0.0.1:9/events/stream', token: 'gw-token' }),
    clientFor: () => fake.client,
    talkChannels: async () => [{ id: 1, enabled: true, codec: 'G.711ulaw', g711: true }, { id: 2, enabled: true, codec: 'AAC', g711: false }],
  };
  const feeds = [];
  const alerts = await createAlerts({
    store, isup, isIsup: (n) => Boolean(n.registrationId && !n.host), settingsFile: await tempFile('la.json'),
    eventsOn: true, wsUrl: talkGateway.url, token: 'gw-token', feedFactory: (o) => { feeds.push(o); return { start() {}, stop() {}, isConnected: () => true }; },
  });
  const app = createApp({ store, service: { forget() {} }, media: { status: () => ({ running: false }), target: () => null }, publicDir: CONFIG.publicDir, alerts, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const port = app.address().port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const overview = (await call('GET', '/api/alerts')).body.data;
    assert.deepEqual([overview.events, overview.talk, overview.recorders], [true, true, [nvr.id]]);
    assert.ok(!JSON.stringify(overview).includes('gw-token'));
    assert.equal((await call('GET', `/api/nvrs/${nvr.id}/live-alerts`)).body.data.enabled, false, 'off by default');
    const noSwitch = await call('PUT', `/api/nvrs/${nvr.id}/live-alerts`, { types: ['motion'] });
    assert.deepEqual([noSwitch.status, noSwitch.body.details.issues], [400, [{ path: 'enabled', message: 'Say whether alerts are on.' }]]);
    const noKinds = await call('PUT', `/api/nvrs/${nvr.id}/live-alerts`, { enabled: true, types: [] });
    assert.deepEqual([noKinds.status, noKinds.body.details.issues], [400, [{ path: 'types', message: 'Choose at least one kind of alert.' }]]);
    const unconfirmed = await call('PUT', `/api/nvrs/${nvr.id}/live-alerts`, { enabled: true, types: ['motion'] });
    assert.equal(unconfirmed.body.code, 'CONFIRM_REQUIRED');
    assert.match(unconfirmed.body.warning, /Notify surveillance center/);
    assert.ok(!fake.calls.length, 'nothing read or changed before the confirmation');
    assert.equal((await call('PUT', `/api/nvrs/${nvr.id}/live-alerts`, { enabled: true, types: ['motion'], confirm: true })).body.data.enabled, true);

    const stream = await fetch(`${base}/api/alerts/stream`);
    const reader = stream.body.getReader();
    await reader.read(); // retry line
    feeds[0].onEvent({ seq: 9, deviceId: 'J1', type: 'motion', state: 'start', channel: 1 });
    const { value } = await reader.read();
    assert.match(Buffer.from(value).toString(), /event: alert\nid: 9-/);
    await reader.cancel();

    assert.deepEqual((await call('GET', `/api/nvrs/${nvr.id}/talk`)).body.data.channels.map((c) => c.id), [1]);
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write([
        `GET /api/nvrs/${nvr.id}/talk/1 HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', ''].join('\r\n')));
      let got = '';
      socket.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n\r\n')) { socket.destroy(); resolve(got); } });
      socket.on('error', reject);
    });
    assert.match(reply, /^HTTP\/1\.1 101/);
    assert.match(reply, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
    assert.ok(!reply.includes('gw-token'));
    assert.match(talkGateway.requests[0], /^GET \/talk\/J1\/1\?codec=g711u HTTP\/1\.1/);

    assert.equal((await call('PUT', `/api/nvrs/${nvr.id}/live-alerts`, { enabled: false })).body.data.enabled, false);
  } finally {
    await new Promise((r) => app.close(r));
    await new Promise((r) => talkGateway.server.close(r));
  }
});

test('createAlerts uses the settings it is given, and the hub reads every org\'s through enabledAcrossOrgs', async () => {
  // Arrange: injected settings (as Postgres mode gives them); no file is named
  const asked = [];
  const settings = {
    get: () => ({ enabled: false, types: [], changed: [], backup: null }), set: async () => undefined, remove: async () => undefined,
    enabled: () => { asked.push('request-bound'); return new Map(); },
    enabledAcrossOrgs: async () => { asked.push('across orgs'); return new Map([['aaaaaaaa', new Set(['motion'])]]); },
  };
  const store = { list: async () => [{ id: 'aaaaaaaa', name: 'Shop', registrationId: 'J1' }], get: async () => null };
  const alerts = await createAlerts({ store, isup: { enabled: false }, isIsup: () => true, settings, eventsOn: false, wsUrl: '', token: '' });

  // Act
  const alert = await alerts.hub.push({ seq: 1, deviceId: 'J1', type: 'motion', state: 'start', channel: 2 });

  // Assert
  assert.equal(alerts.settings, settings);
  assert.equal(alert.nvrId, 'aaaaaaaa');
  assert.deepEqual(asked, ['across orgs']);
});
