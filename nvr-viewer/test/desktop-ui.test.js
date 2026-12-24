// The shared pages in the desktop app: what they learn about where they run, "Watch from anywhere", "This PC"
// and the download offer.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { appInfoFrom, loadAppInfo, placeShort, placeText, resetAppInfo, serverHost } from '../public/js/app-info.js';
import { blockedReason, changeLines, hikConnectAfter, nowLines, shortFingerprint } from '../public/js/desktop/publish-model.js';
import { describeDevice } from '../public/js/account/account-model.js';

let restore;
before(() => {
  restore = installFakeDom();
  globalThis.document.body = new FakeElement('body');
  FakeElement.prototype.showModal = function showModal() { this.open = true; };
  FakeElement.prototype.close = function close() { this.dispatch('close'); };
});
after(() => { restore(); delete FakeElement.prototype.showModal; delete FakeElement.prototype.close; });
beforeEach(resetAppInfo);

const DESKTOP = Object.freeze({ version: '1.0.0', serverUrl: 'https://203.0.113.5/nvr/', serverName: 'Test', serverReached: true, canAddToServer: true });
const HIK = Object.freeze({ kind: 'isup', now: { enabled: false, address: '', port: null, connected: null }, hikConnect: { enabled: true, connected: true }, before: null, supported: true, address: '203.0.113.5', port: 7660, serverId: null, isOurs: false, canAdd: true });
const CP = Object.freeze({ ...HIK, kind: 'autoConnect', hikConnect: null, port: 7000, now: { enabled: true, address: '198.51.100.9', port: 9500, connected: true } });
const texts = (node) => [node.textContent, ...node.strings, ...node.children.flatMap(texts)].filter(Boolean).join(' | ');
const settle = () => new Promise((r) => setTimeout(r, 5));
const buttonOf = (root, text) => root.querySelectorAll('button').find((b) => texts(b).includes(text));

test('a browser on our server: no desktop part, and adding by address only when the server says so', () => {
  assert.deepEqual({ ...appInfoFrom({ localRecorders: { enabled: false } }) }, { desktop: null, localRecorders: false });
  assert.equal(appInfoFrom({}).localRecorders, true, 'an older server always offered it');
  assert.equal(appInfoFrom({ desktop: DESKTOP }).desktop.serverUrl, DESKTOP.serverUrl);
});

test('recorders dial in to the server, also when the page itself is at 127.0.0.1', async () => {
  await loadAppInfo(async () => ({ desktop: DESKTOP }));
  assert.equal(await serverHost('127.0.0.1'), '203.0.113.5');
  resetAppInfo();
  await loadAppInfo(async () => ({}));
  assert.equal(await serverHost('cctv.example'), 'cctv.example');
});

test('each recorder says where its video comes from, only in the desktop app', () => {
  assert.equal(placeText({}), '');
  assert.equal(placeShort({ desktop: { place: 'pc' } }), 'This PC');
  assert.equal(placeShort({ desktop: { place: 'both', direct: true } }), 'Direct');
  assert.equal(placeText({ desktop: { place: 'both', direct: false } }), 'through the server');
});

test('the app is named in the list of signed-in devices', () => {
  assert.equal(describeDevice('NVR-Viewer-Desktop/1.0.0 (Windows)'), 'NVR Viewer app on Windows');
});

test('Hikvision: ISUP is turned on, Hik-Connect may stop', () => {
  assert.deepEqual(nowLines(HIK).map((l) => l.value), ['Off', 'On']);
  const said = changeLines(HIK).join(' ');
  assert.match(said, /ISUP is turned on and connects to our server \(203\.0\.113\.5, port 7660\)/);
  assert.match(said, /Hik-Connect may stop/);
  assert.doesNotMatch(changeLines({ ...HIK, hikConnect: { enabled: false } }).join(' '), /Hik-Connect may stop/);
});

test('CP Plus: what is connected now is named, with that it will be disconnected', () => {
  assert.equal(nowLines(CP)[0].value, 'On, to 198.51.100.9:9500 (connected)');
  assert.match(changeLines(CP).join(' '), /198\.51\.100\.9:9500 is disconnected/);
});

test('reasons it cannot be done are said before anything is asked', () => {
  assert.equal(blockedReason(HIK), '');
  assert.match(blockedReason({ ...HIK, serverId: 'aaaa0001' }), /on our server already/);
  assert.match(blockedReason({ ...HIK, isOurs: true }), /already set to connect/);
  assert.match(blockedReason({ ...HIK, supported: false }), /can't be changed from here/);
  assert.match(blockedReason({ ...HIK, port: null }), /doesn't take connections/);
  assert.match(blockedReason({ ...HIK, canAdd: false }), /role/);
});

test('Hik-Connect is compared with before', () => {
  assert.equal(hikConnectAfter({ enabled: false }, null), '');
  assert.match(hikConnectAfter({ enabled: true, connected: true }, { enabled: false }), /now off/);
  assert.match(hikConnectAfter({ enabled: true, connected: true }, { enabled: true, connected: false }), /not connected now/);
  assert.match(hikConnectAfter({ enabled: true, connected: true }, { enabled: true, connected: true }), /still on/);
  assert.equal(shortFingerprint('a1b2c3d4e5f60718ffff'), 'A1:B2:C3:D4:E5:F6:07:18');
});

async function openWith(client, { onChanged, serverApi } = {}) {
  const { openPublish } = await import('../public/js/desktop/publish-dialog.js');
  const closed = openPublish({ id: 'aaaa0001', name: 'Shed' }, { client, onChanged, serverApi });
  await settle();
  return { dialog: document.body.children.at(-1), closed };
}

test('"Watch from anywhere" changes nothing until agreed, then follows to connected', async () => {
  const sent = [];
  let changed = 0;
  const client = {
    connection: async () => HIK, connect: async (id, input) => { sent.push([id, input]); return {}; },
    connectionProgress: async () => ({ stage: 'connected', serverId: 'cccc0001', waiting: [] }),
  };
  const { dialog, closed } = await openWith(client, { onChanged: () => { changed += 1; } });
  const go = buttonOf(dialog, 'Connect to our server');
  assert.ok(go.getAttribute('disabled') !== null, 'not before the person agrees');
  const box = dialog.querySelector('input');
  box.checked = true;
  box.dispatch('input');
  assert.equal(go.disabled, false);
  assert.equal(sent.length, 0);
  go.click();
  await settle();
  assert.deepEqual(sent, [['aaaa0001', {}]]);
  assert.match(texts(dialog), /Connected to our server.*Hik-Connect is still on/);
  assert.ok(changed >= 1);
  buttonOf(dialog, 'Done').click();
  await closed;
});

test('a recorder that needs a restart: asked first, then restarted once and followed; later is fine too', async () => {
  let restarts = 0;
  const client = {
    connection: async () => HIK, connect: async () => ({ needsRestart: true }), putBack: async () => ({ needsRestart: true }),
    restartRecorder: async () => { restarts += 1; if (restarts === 1) throw new Error('No answer.'); }, connectionProgress: async () => ({ stage: 'connected', serverId: 'cccc0001', waiting: [] }),
  };
  const { dialog, closed } = await openWith(client);
  const box = dialog.querySelector('input');
  box.checked = true;
  box.dispatch('input');
  buttonOf(dialog, 'Connect to our server').click();
  await settle();
  assert.match(texts(dialog), /only after a restart.*does not record/s);
  assert.equal(restarts, 0);
  buttonOf(dialog, 'Restart it now').click();
  await settle();
  assert.match(texts(dialog), /No answer\./);
  buttonOf(dialog, 'Restart it now').click();
  await settle();
  assert.equal(restarts, 2);
  assert.match(texts(dialog), /Connected to our server/);
  dialog.close();
  await closed;

  const waiting = { ...HIK, serverId: 'cccc0001', now: { enabled: true, address: '203.0.113.5', port: 7660, connected: false }, before: { enabled: false, address: '', needsRestart: true } };
  const again = await openWith({ ...client, connection: async () => waiting });
  assert.match(texts(again.dialog), /only after a restart/, 'still said when opened again');
  buttonOf(again.dialog, 'Put it back').click();
  buttonOf(again.dialog, 'Put it back').click();
  await settle();
  assert.match(texts(again.dialog), /earlier settings again.*only after a restart/s);
  again.dialog.close();
  await again.closed;
});

test('CP Plus asks for the login, and a refusal leaves the offer open with the reason', async () => {
  const sent = [];
  const client = { connection: async () => CP, connect: async (id, input) => { sent.push(input); throw new Error('Wrong password.'); } };
  const { dialog, closed } = await openWith(client);
  const [user, pass, box] = dialog.querySelectorAll('input');
  user.value = ' admin '; pass.value = 'made-up'; box.checked = true;
  box.dispatch('input');
  buttonOf(dialog, 'Connect to our server').click();
  await settle();
  assert.deepEqual(sent, [{ username: 'admin', password: 'made-up' }]);
  assert.match(texts(dialog), /Wrong password\./);
  assert.ok(buttonOf(dialog, 'Connect to our server'));
  buttonOf(dialog, 'Cancel').click();
  await closed;
});

test('a new certificate is approved by the person, on the server entry', async () => {
  const approved = [];
  const stages = [{ stage: 'certificate', serverId: 'cccc0001', waiting: [{ fingerprint: 'ab'.repeat(32), ip: '198.51.100.2' }] }, { stage: 'connected', serverId: 'cccc0001', waiting: [] }];
  const client = { connection: async () => ({ ...CP, before: CP.now, serverId: 'cccc0001' }), connectionProgress: async () => stages.shift() };
  const { dialog, closed } = await openWith(client, { serverApi: { approveCertificate: async (...a) => { approved.push(a); } } });
  buttonOf(dialog, 'Check the connection').click();
  await settle();
  assert.match(texts(dialog), /198\.51\.100\.2/);
  buttonOf(dialog, 'Approve').click();
  await settle();
  assert.deepEqual(approved, [['cccc0001', 'ab'.repeat(32)]]);
  assert.match(texts(dialog), /Connected to our server/);
  buttonOf(dialog, 'Done').click();
  await closed;
});

test('"Put it back" asks first', async () => {
  let back = 0;
  const client = { connection: async () => ({ ...HIK, before: HIK.now, serverId: 'cccc0001' }), putBack: async () => { back += 1; return {}; } };
  const { dialog, closed } = await openWith(client);
  buttonOf(dialog, 'Put it back…').click();
  assert.equal(back, 0);
  assert.match(texts(dialog), /leaves our server for everyone/);
  buttonOf(dialog, 'Put it back').click();
  await settle();
  assert.equal(back, 1);
  assert.match(texts(dialog), /earlier settings again/);
  buttonOf(dialog, 'Done').click();
  await closed;
});

test('the download is offered only when this server has the app', async () => {
  const { desktopDownload } = await import('../public/js/desktop/download-block.js');
  assert.equal(await desktopDownload({ release: async () => null }), null);
  assert.equal(await desktopDownload({ release: async () => { throw new Error('404'); } }), null);
  const block = await desktopDownload({ release: async () => ({ version: '1.2.0', size: 150 * 1024 * 1024 }) });
  assert.match(texts(block), /Download desktop app/);
  assert.match(texts(block), /version 1\.2\.0 · 150 MB/);
  assert.equal(block.querySelector('a').getAttribute('href'), 'api/desktop-app/download');
});

test('"This PC": start with Windows is saved, a refusal turns the switch back, updates are said plainly', async () => {
  const { pcSettings, updateText } = await import('../public/js/desktop/pc-settings.js');
  const saved = [];
  let asked = 0;
  const client = {
    state: async () => ({ startWithWindows: false, engine: { running: asked++ > 0, reason: asked > 1 ? '' : 'It is starting.' }, update: { stage: 'available', version: '1.3.0' }, recorders: [{ id: 'aaaa0001', name: 'Shed', serverId: null }] }),
    saveSettings: async (s) => { saved.push(s); if (saved.length > 1) throw new Error('No.'); return s; },
  };
  const { node: block } = pcSettings(appInfoFrom({ desktop: DESKTOP }).desktop, { client });
  await settle();
  assert.match(texts(block), /can't be reached now.*It is starting\./);
  assert.ok(buttonOf(block, 'Install and restart'));
  assert.ok(buttonOf(block, 'Watch from anywhere…'));
  const toggle = block.querySelector('input');
  toggle.checked = true; toggle.dispatch('change'); await settle();
  assert.deepEqual(saved, [{ startWithWindows: true }]);
  toggle.checked = false; toggle.dispatch('change'); await settle();
  assert.equal(toggle.checked, true);
  assert.equal(updateText({ stage: 'downloading', version: '1.3.0', percent: 40 }), 'Downloading version 1.3.0… 40%');
  assert.equal(updateText(null), '');
});

test('replacing another ISUP service: its key cannot be kept, and that is said first', () => {
  const other = { ...HIK, now: { ...HIK.now, enabled: true, address: '198.51.100.9', port: 7660 } };
  assert.match(changeLines(other).join(' '), /ISUP key for 198\.51\.100\.9:7660 can't be read/);
  assert.doesNotMatch(changeLines({ ...HIK, now: { ...HIK.now, enabled: false, address: '' } }).join(' '), /can't be read/);
});

test('an entry left on our server can be removed from the window', async () => {
  const sent = [];
  const client = { connection: async () => ({ ...HIK, serverId: 'cccc0001', unfinished: true }), putBack: async (...a) => { sent.push(a); } };
  const { dialog, closed } = await openWith(client);
  assert.match(texts(dialog), /still listed on our server/);
  buttonOf(dialog, 'Finish removing').click();
  await settle();
  assert.deepEqual(sent, [['aaaa0001', {}]]);
  buttonOf(dialog, 'Done').click();
  await closed;
});

test('connected for another organisation: the reason, and the recorder alone can still be put back', async () => {
  const sent = [];
  const client = { connection: async () => ({ ...HIK, before: HIK.now, serverId: 'cccc0001' }), putBack: async (_id, options) => {
    sent.push(options);
    if (!options.recorderOnly) throw Object.assign(new Error('Switch to Shops, then put it back.'), { code: 'OTHER_ORG' });
  } };
  const { dialog, closed } = await openWith(client);
  buttonOf(dialog, 'Put it back…').click();
  buttonOf(dialog, 'Put it back').click();
  await settle();
  assert.match(texts(dialog), /Switch to Shops/);
  buttonOf(dialog, 'Put back the recorder only').click();
  await settle();
  assert.deepEqual(sent, [{}, { recorderOnly: true }]);
  assert.match(texts(dialog), /earlier settings again.*still listed on our server/);
  buttonOf(dialog, 'Done').click();
  await closed;
});
