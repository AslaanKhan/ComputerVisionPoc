import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateNvrInput } from '../src/validation.js';
import { createStore, toPublic } from '../src/store.js';

const VALID = { host: '192.168.1.238', username: 'viewer', password: 'p@ss:word' };

test('validateNvrInput applies defaults', () => {
  const result = validateNvrInput(VALID);
  assert.ok(result.ok);
  assert.deepEqual({ ...result.value }, {
    name: '192.168.1.238', host: '192.168.1.238', httpPort: 80, rtspPort: 554, sdkPort: 25001, useHttps: false,
    vendor: 'auto', registrationId: '', username: 'viewer', password: 'p@ss:word', isupKey: '',
  });
});

test('validateNvrInput accepts hostnames, IPv6 and string ports', () => {
  assert.ok(validateNvrInput({ ...VALID, host: 'nvr.example.local', httpPort: '8080' }).ok);
  assert.ok(validateNvrInput({ ...VALID, host: 'fd7a:115c:a1e0::1' }).ok);
});

test('validateNvrInput rejects URLs, bad ports and missing credentials', () => {
  const result = validateNvrInput({ host: 'http://1.2.3.4/x', httpPort: 70000, username: 'a"b' });
  assert.equal(result.ok, false);
  const text = result.errors.join('\n');
  assert.match(text, /host:/);
  assert.match(text, /httpPort:/);
  assert.match(text, /username:/);
  assert.match(text, /password:/);
  assert.equal(validateNvrInput(null).ok, false);
});

test('store adds, persists, reloads and removes recorders', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-store-')), 'nvrs.json');
  const store = await createStore(file);
  const record = await store.add(validateNvrInput(VALID).value);
  assert.match(record.id, /^[a-f0-9]{8}$/);
  assert.equal(store.get(record.id).host, '192.168.1.238');

  const reloaded = await createStore(file);
  assert.equal(reloaded.list().length, 1);

  assert.equal(await reloaded.remove(record.id), true);
  assert.equal(await reloaded.remove(record.id), false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).nvrs, []);
});

test('store reports a corrupt file clearly', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-store-')), 'nvrs.json');
  await writeFile(file, '{ not json');
  await assert.rejects(createStore(file), /Cannot read saved recorders/);
});

test('toPublic strips the password', () => {
  assert.equal('password' in toPublic({ id: 'x', password: 'secret', host: 'h' }), false);
});

test('validateNvrInput accepts known brands only', () => {
  assert.equal(validateNvrInput({ ...VALID, vendor: 'dahua' }).value.vendor, 'dahua');
  assert.equal(validateNvrInput({ ...VALID, vendor: 'acme' }).ok, false);
});

test('validateNvrInput rejects host:port and accepts real IPv6 only', () => {
  assert.equal(validateNvrInput({ ...VALID, host: '192.168.1.238:80' }).ok, false);
  assert.equal(validateNvrInput({ ...VALID, host: 'nvr.local:8080' }).ok, false);
  assert.equal(validateNvrInput({ ...VALID, host: '1:2' }).ok, false);
  assert.ok(validateNvrInput({ ...VALID, host: '::1' }).ok);
});

test('store keeps every record when adds and removes overlap', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-store-')), 'nvrs.json');
  const store = await createStore(file);
  const input = validateNvrInput(VALID).value;
  const [a, b, c] = await Promise.all([store.add(input), store.add(input), store.add(input)]);
  assert.equal(store.list().length, 3);
  const removed = await Promise.all([store.remove(a.id), store.remove(b.id), store.remove('ffffffff')]);
  assert.deepEqual(removed, [true, true, false]);
  assert.deepEqual(store.list().map((n) => n.id), [c.id]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).nvrs.map((n) => n.id), [c.id]);
});
