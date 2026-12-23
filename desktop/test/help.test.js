import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDesktopApi } from '../src/desktop-api.js';
import { cleanNotes, parseNotes } from '../src/release-notes.js';
import { createTroubleshooter } from '../src/troubleshoot.js';
import { createWhatsNew } from '../src/whats-new.js';

const memoryOf = (values = {}) => { const kept = new Map(Object.entries(values)); return { get: (k) => kept.get(k), set: (k, v) => kept.set(k, v) }; };
const NOTES = cleanNotes([
  { version: '1.0.3', items: [{ kind: 'security', text: 'A fix' }] }, { version: '1.0.2', items: [{ kind: 'new', text: 'A thing' }] }, { version: '1.0.1', items: [{ kind: 'new', text: 'First' }] },
]);

test('what is new shows once after an update, with every version in between, and never on a first run', () => {
  const memory = memoryOf();
  const first = createWhatsNew({ memory, version: '1.0.1', notes: NOTES, isFirstRun: true });
  assert.equal(first.unseen(), null);
  const after = createWhatsNew({ memory, version: '1.0.3', notes: NOTES, isFirstRun: false });
  assert.deepEqual(after.unseen().notes.map((n) => n.version), ['1.0.3', '1.0.2']);
  assert.equal(after.unseen().hasSecurityFix, true);
  after.markSeen();
  assert.equal(after.unseen(), null);
  assert.equal(after.all().length, 3);
  assert.deepEqual(createWhatsNew({ memory: memoryOf(), version: '1.0.2', notes: NOTES, isFirstRun: false }).unseen().notes.map((n) => n.version), ['1.0.2'], 'updated from 1.0.1, which noted nothing');
});

test('the notes kept with the app are complete and start with its version or a coming one', () => {
  const notes = parseNotes(readFileSync(new URL('../config/release-notes.json', import.meta.url), 'utf8'));
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(notes.some((n) => n.version === version), `say what is new in ${version}`);
  assert.ok(notes.every((n) => n.date));
});

const setup = ({ answer = { status: 200, headers: { date: new Date().toUTCString() } }, fails = null, running = true, free = 50e9, update = null } = {}) => createTroubleshooter({
  server: { name: 'Our server', call: async () => { if (fails) throw new Error(fails); return answer; } },
  info: () => ({ version: '1.0.2', serverUrl: 'https://example.test/nvr/' }), engineState: () => ({ running, reason: running ? '' : 'It stopped.' }),
  freeDisk: async () => free, engineStartMs: 0, updates: { state: () => update ?? { stage: 'none' } },
});
const wrong = async (options) => (await setup(options).run()).checks.filter((c) => !c.ok);

test('troubleshooting: all well', async () => {
  const { checks, report } = await setup().run();
  assert.deepEqual(checks.map((c) => [c.key, c.ok]), [['server', true], ['clock', true], ['engine', true], ['disk', true], ['update', true]]);
  assert.match(report, /^NVR Viewer 1\.0\.2\nServer: https:\/\/example\.test\/nvr\//);
});

test('troubleshooting: each problem is named, with what to do', async () => {
  const cases = [
    [{ fails: 'Our server isn\'t answering.' }, 'server'], [{ answer: { status: 502, headers: {} } }, 'server'],
    [{ answer: { status: 200, headers: { date: new Date(Date.now() - 600e3).toUTCString() } } }, 'clock'],
    [{ running: false }, 'engine'], [{ free: 1000 }, 'disk'], [{ update: { stage: 'failed', error: 'Lost.' } }, 'update'], [{ update: { stage: 'available', notInstalled: '1.0.3' } }, 'update'],
  ];
  for (const [options, key] of cases) {
    const found = await wrong(options);
    assert.deepEqual(found.map((c) => c.key), [key]);
    assert.ok(found[0].fix.length > 20);
  }
});

test('the page asks: checks also before signing in; the choice and the notes only after', async () => {
  const calls = [];
  const updates = { state: () => ({ mode: 'ask' }), setMode: (m) => calls.push(m) };
  const whatsNew = { unseen: () => null, all: () => NOTES, markSeen: () => calls.push('seen') };
  const api = createDesktopApi({ info: () => ({}), engineState: () => ({ running: true, reason: '' }), login: { get: () => false, set() {} }, openWindow() {},
    updates, whatsNew, troubleshooter: setup(), openLogs: () => calls.push('logs'), restart: () => calls.push('restart') });
  const gateway = { ok: (data) => ({ status: 200, data }), fail: (status) => ({ status }), pairing: {}, localRecorders: () => [] };
  const ask = (method, name, { signedIn = true, body = {} } = {}) => api({ req: { method }, url: new URL(`http://x/api/desktop/${name}`), signedIn, body: async () => body, gateway });
  assert.equal((await ask('GET', 'check', { signedIn: false })).data.checks.length, 5);
  await ask('POST', 'logs', { signedIn: false });
  await ask('POST', 'restart', { signedIn: false });
  assert.equal((await ask('GET', 'whats-new', { signedIn: false })).status, 401);
  assert.equal((await ask('GET', 'whats-new')).data.notes.length, 3);
  await ask('POST', 'whats-new/seen');
  assert.equal((await ask('PUT', 'settings', { body: { updateMode: 'night' } })).status, 200);
  assert.equal((await ask('PUT', 'settings', { body: { updateMode: 'never' } })).status, 400);
  assert.deepEqual(calls, ['logs', 'restart', 'seen', 'night']);
});

test('troubleshooting right after the app opened waits for the part that is still starting', async () => {
  let asked = 0;
  const { checks } = await createTroubleshooter({
    server: { name: 'Our server', call: async () => ({ status: 200, headers: {} }) }, info: () => ({ version: '1', serverUrl: '' }),
    engineState: () => ({ running: (asked += 1) > 2, reason: '' }), freeDisk: async () => 50e9,
  }).run();
  assert.equal(checks.find((c) => c.key === 'engine').ok, true);
});
