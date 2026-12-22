// Live alerts and talk when things go wrong: a PUT whose answer is lost, triggers changed on the
// recorder since, another device behind the same entry, a gateway that restarted, a settings file
// that cannot be written, and talk links that never open or are too many. Loopback fakes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEventFeed } from '../src/alerts/event-feed.js';
import { createAlertSettings } from '../src/alerts/alert-settings.js';
import { createLiveAlerts } from '../src/alerts/live-alerts.js';
import { createTalkProxy } from '../src/alerts/talk-proxy.js';
import { CENTER_NOTIFICATION, hasCenter, withCenter, withoutCenter } from '../src/alerts/triggers.js';
import { IsapiError } from '../src/isapi/client.js';
import { fakeTriggers } from './helpers/alert-fakes.js';

const NVR = Object.freeze({ id: 'c0ffee01' });
const tempDir = () => mkdtemp(path.join(tmpdir(), 'nvr-alerts-r-'));
const newLive = async () => {
  const settings = await createAlertSettings(path.join(await tempDir(), 'la.json'));
  return { settings, live: createLiveAlerts({ settings, now: () => 1 }) };
};

test('a PUT that landed but whose answer was lost is still put back when alerts are turned off', async () => {
  // Arrange: VMD-1 is changed on the recorder, then the link drops before the answer.
  let lose = true;
  const fake = fakeTriggers({ hooks: { put: (id) => { if (id !== 'VMD-1' || !lose) return undefined; lose = false; return 'lost'; } } });
  const original = fake.docs.get('VMD-1');
  const { settings, live } = await newLive();
  // Act
  const on = await live.enable(NVR, fake.client, ['motion']);
  // Assert
  assert.deepEqual(on.results.map((r) => [r.trigger, r.status]), [['VMD-1', 'failed']], 'the run stops at a broken link');
  assert.ok(hasCenter(fake.docs.get('VMD-1')), 'the recorder did take it');
  assert.deepEqual(settings.get(NVR.id).changed, ['VMD-1'], 'marked changed before the PUT');
  assert.equal(await live.hasChanges(NVR.id), true);
  const off = await live.disable(NVR, fake.client);
  assert.deepEqual(off.results.map((r) => [r.trigger, r.status]), [['VMD-1', 'restored']]);
  assert.equal(fake.docs.get('VMD-1'), original);
  assert.equal(await live.hasChanges(NVR.id), false);
});

test('turning off minds changes made on the recorder since, and compares the whole document', async () => {
  // Arrange
  const fake = fakeTriggers();
  const { settings, live } = await newLive();
  await live.enable(NVR, fake.client, ['motion']);
  const edited = fake.docs.get('VMD-1').replace('<id>email</id>', '<id>email2</id>');
  fake.docs.set('VMD-1', edited); // someone changed it on the recorder, our notification is still there
  fake.docs.set('VMD-2', fake.docs.get('VMD-2').replace(CENTER_NOTIFICATION, '')); // someone took ours out
  const putsBefore = fake.calls.filter(([m]) => m === 'PUT').length;
  // Act
  const off = await live.disable(NVR, fake.client);
  // Assert
  assert.deepEqual(off.results.map((r) => [r.trigger, r.status]), [['VMD-1', 'center-removed'], ['VMD-2', 'unchanged']]);
  assert.equal(fake.docs.get('VMD-1'), withoutCenter(edited), 'only the centre notification is taken out');
  assert.match(fake.docs.get('VMD-1'), /<id>email2<\/id>/, 'their change is kept');
  assert.equal(fake.calls.filter(([m]) => m === 'PUT').length - putsBefore, 1, 'nothing written blindly');
  assert.deepEqual(settings.get(NVR.id).changed, []);
});

test('a restore the recorder does not keep stays listed; another device behind the entry is not written', async () => {
  const fake = fakeTriggers();
  const { settings, live } = await newLive();
  await live.enable(NVR, fake.client, ['motion']);
  fake.state.serial = 'ANOTHER-BOX';
  await assert.rejects(live.disable(NVR, fake.client), (err) => err instanceof IsapiError && err.code === 'DEVICE_CHANGED');
  assert.deepEqual(settings.get(NVR.id).changed, ['VMD-1', 'VMD-2'], 'kept for the right recorder');

  fake.state.serial = 'J13218363';
  const stubborn = fakeTriggers({ ignore: new Set(['VMD-2']) });
  stubborn.docs.set('VMD-1', fake.docs.get('VMD-1'));
  stubborn.docs.set('VMD-2', fake.docs.get('VMD-2'));
  const off = await live.disable(NVR, stubborn.client);
  assert.deepEqual(off.results.map((r) => [r.trigger, r.status]), [['VMD-1', 'restored'], ['VMD-2', 'differs']]);
  assert.deepEqual(off.notRestored, ['VMD-2']);
  assert.deepEqual(Object.keys(settings.get(NVR.id).backup.triggers), ['VMD-2'], 'only what is left is kept');
});

test('withoutCenter takes out only centre notifications', () => {
  const doc = withCenter('<EventTrigger><id>VMD-1</id><EventTriggerNotificationList><EventTriggerNotification><id>email</id><notificationMethod>email</notificationMethod></EventTriggerNotification></EventTriggerNotificationList></EventTrigger>');
  assert.equal(withoutCenter(doc), '<EventTrigger><id>VMD-1</id><EventTriggerNotificationList><EventTriggerNotification><id>email</id><notificationMethod>email</notificationMethod></EventTriggerNotification></EventTriggerNotificationList></EventTrigger>');
});

test('alert settings: a failed save fails only itself, memory changes only once written', async () => {
  const dir = await tempDir();
  const blocker = path.join(dir, 'data');
  await writeFile(blocker, 'not a folder');
  const settings = await createAlertSettings(path.join(blocker, 'la.json'));
  await assert.rejects(settings.set('aaaaaaaa', { enabled: true, types: ['motion'], changed: [], backup: null }));
  assert.equal(settings.get('aaaaaaaa').enabled, false, 'not in memory either');
  await rm(blocker);
  await settings.set('bbbbbbbb', { enabled: true, types: ['disk'], changed: [], backup: null });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(blocker, 'la.json'), 'utf8'))), ['bbbbbbbb']);
  await settings.remove('bbbbbbbb');
  assert.equal(settings.get('bbbbbbbb').enabled, false);
});

test('the event feed skips events seen already, counts missed ones, and starts over after a gateway restart', async () => {
  const seen = [];
  let connections = 0;
  const gateway = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ events: [], latest: 2, next: 2, missed: false })); // restarted: its numbers start again
      return;
    }
    connections += 1;
    seen.push(url.searchParams.get('since'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const alarm = (seq) => `id: ${seq}\nevent: alarm\ndata: ${JSON.stringify({ seq, type: 'motion', deviceId: 'J1' })}\n\n`;
    if (connections === 1) res.end(`${alarm(7)}${alarm(7)}event: missed\ndata: {"after":7}\n\n`);
    else res.write(alarm(1));
  });
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const events = [];
  const feed = createEventFeed({ url: `http://127.0.0.1:${gateway.address().port}/events/stream`, token: 't', onEvent: (e) => events.push(e.seq) });
  feed.start();
  try {
    const end = Date.now() + 5000;
    while (events.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events, [7, 1], 'the repeat of 7 is skipped; 1 after the restart is new');
    assert.deepEqual(seen, [null, '0']);
    assert.equal(feed.missedCount(), 1);
  } finally {
    feed.stop();
    gateway.closeAllConnections();
    await new Promise((r) => gateway.close(r));
  }
});

/** An HTTP server whose upgrades go to a talk proxy. */
async function talkServer(proxyOptions) {
  const proxy = createTalkProxy({ findRecorder: (id) => ({ id, registrationId: 'J1' }), canTalk: () => true, token: 'gw', ...proxyOptions });
  const server = http.createServer((req, res) => res.end());
  server.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { proxy, server, port: server.address().port };
}

/** Opens a talk upgrade; resolves with what came back first (or '' when closed without a word). */
function upgrade(port, nvrId = 'aaaaaaaa', extra = []) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write([
      `GET /api/nvrs/${nvrId}/talk/1 HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', ...extra, '', ''].join('\r\n')));
    let got = '';
    socket.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n\r\n')) resolve({ text: got, socket }); });
    socket.on('close', () => resolve({ text: got, socket }));
    socket.on('error', reject);
  });
}

test('talk: a gateway that never switches protocols is given up on; links are capped per recorder', async () => {
  // A gateway that accepts the connection and then says nothing.
  const silent = net.createServer(() => undefined);
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const quiet = await talkServer({ wsUrl: `ws://127.0.0.1:${silent.address().port}`, handshakeMs: 100 });
  try {
    const started = Date.now();
    const { text } = await upgrade(quiet.port);
    assert.equal(text, '', 'closed, not left hanging');
    assert.ok(Date.now() - started < 3000);
    const end = Date.now() + 2000;
    while (quiet.proxy.openCount() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.equal(quiet.proxy.openCount(), 0, 'the slot is given back');
  } finally {
    silent.close();
    quiet.server.close();
  }

  // A gateway that switches protocols and keeps the link.
  const live = net.createServer((socket) => socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')));
  await new Promise((r) => live.listen(0, '127.0.0.1', r));
  const open = await talkServer({ wsUrl: `ws://127.0.0.1:${live.address().port}`, handshakeMs: 100 });
  try {
    const first = await upgrade(open.port);
    assert.match(first.text, /^HTTP\/1\.1 101/);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(first.socket.destroyed, false, 'no timeout once the link is open');
    const second = await upgrade(open.port);
    assert.match(second.text, /^HTTP\/1\.1 429/, 'one talk per recorder');
    first.socket.destroy();
    second.socket.destroy();
  } finally {
    live.close();
    open.server.closeAllConnections();
    open.server.close();
  }
});

test('talk: an upgrade from another site (Origin) is refused before it reaches the gateway', async () => {
  const { createApp } = await import('../src/app.js');
  const { createStore } = await import('../src/store.js');
  const { CONFIG } = await import('../src/config.js');
  const store = await createStore(path.join(await tempDir(), 'nvrs.json'));
  const nvr = await store.add({ name: 'Shop', vendor: 'hikvision', host: '', registrationId: 'J1', httpPort: 80, rtspPort: 554, useHttps: false, username: '', password: '' });
  const reached = [];
  const alerts = {
    talk: { handleUpgrade: () => { reached.push(1); return true; } },
    isIsup: () => true, hasChanges: () => false, forget: async () => undefined, status: async () => ({ events: false, talk: true }),
  };
  const app = createApp({ store, service: { forget() {} }, media: { status: () => ({ running: false }), target: () => null }, publicDir: CONFIG.publicDir, alerts, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  try {
    const { text } = await upgrade(app.address().port, nvr.id, ['Origin: http://evil.example']);
    assert.match(text, /^HTTP\/1\.1 403/);
    assert.equal(reached.length, 0);
  } finally {
    app.closeAllConnections();
    await new Promise((r) => app.close(r));
  }
});
