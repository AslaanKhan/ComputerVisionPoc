import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';

const FP_A = 'a1'.repeat(32);
const FP_B = 'b2'.repeat(32);
let restore;
let ui;
before(async () => {
  restore = installFakeDom();
  ui = await import('../public/js/certificate-approval.js');
});
after(() => restore());

const remote = (extra = {}) => ({ id: 'c0ffee01', name: 'Branch', host: '', registrationId: 'BRANCH1', vendor: 'cpplus', ...extra });
const settle = () => new Promise((r) => setTimeout(r, 0));
const texts = (node) => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);
const buttons = (node) => node.querySelectorAll('button');
let clock = 0;
const nextClock = () => { clock += 1_000_000; return () => clock; }; // a fresh cache window per test

test('only a CP Plus recorder at another site gets a certificate block', () => {
  assert.equal(ui.showsCertificate(remote()), true);
  assert.equal(ui.showsCertificate(remote({ vendor: 'auto' })), true);
  assert.equal(ui.showsCertificate(remote({ vendor: 'hikvision' })), false);
  assert.equal(ui.showsCertificate(remote({ host: '10.0.0.5' })), false);
  assert.equal(ui.certificateBlock(remote({ host: '10.0.0.5' })), null);
});

test('fingerprints read like a certificate viewer shows them', () => {
  assert.equal(ui.formatFingerprint('a1b2c3'), 'A1:B2:C3');
  assert.equal(ui.shortFingerprint(FP_A), 'A1:A1:A1:A1:A1:A1:A1:A1…');
});

test('the model: approved, nothing yet, or waiting (newest first, a warning when several)', () => {
  assert.equal(ui.certificateModel(null).kind, 'loading');
  assert.equal(ui.certificateModel({ approved: FP_A, waiting: [] }).kind, 'approved');
  assert.equal(ui.certificateModel({ approved: '', waiting: [] }).kind, 'none');
  const model = ui.certificateModel({
    approved: '', waiting: [{ fingerprint: FP_A, lastSeenAt: 1 }, { fingerprint: FP_B, lastSeenAt: 2 }],
  });
  assert.equal(model.kind, 'waiting');
  assert.equal(model.conflict, true);
  assert.equal(model.waiting[0].fingerprint, FP_B);
});

test('a waiting certificate shows its address and fingerprint, and Approve sends that fingerprint', async () => {
  // Arrange
  const calls = [];
  let changed = 0;
  const client = {
    certificate: async () => ({ approved: '', waiting: [{ fingerprint: FP_A, ip: '198.51.100.7', lastSeenAt: 1, attempts: 3 }] }),
    approveCertificate: async (id, fp) => { calls.push([id, fp]); return { approved: fp, waiting: [] }; },
  };
  const box = ui.certificateBlock(remote(), { client, onChanged: () => { changed += 1; }, now: nextClock() });
  await settle();
  const shown = texts(box).join(' | ');
  assert.match(shown, /Waiting for your approval/);
  assert.match(shown, /198\.51\.100\.7/);
  assert.match(shown, /A1:A1:A1/);
  // Act
  const approve = buttons(box).find((b) => b.textContent === 'Approve');
  approve.click();
  await settle();
  // Assert
  assert.deepEqual(calls, [['c0ffee01', FP_A]]);
  assert.equal(changed, 1);
  assert.match(texts(box).join(' | '), /Approved/);
});

test('Forget asks first, and does nothing when cancelled', async () => {
  const forgets = [];
  let answer = false;
  const client = {
    certificate: async () => ({ approved: FP_A, waiting: [] }),
    forgetCertificate: async (id) => { forgets.push(id); return { approved: '', waiting: [] }; },
  };
  const box = ui.certificateBlock(remote({ tlsPin: FP_A }), { client, ask: async () => answer, now: nextClock() });
  await settle();
  const forget = () => buttons(box).find((b) => b.textContent === 'Forget certificate…');
  forget().click();
  await settle();
  assert.deepEqual(forgets, [], 'cancelled');
  answer = true;
  forget().click();
  await settle(); await settle();
  assert.deepEqual(forgets, ['c0ffee01']);
  assert.match(texts(box).join(' | '), /Waiting for the recorder to dial in/);
});

test('a server error is shown in the block, not thrown', async () => {
  const client = { certificate: async () => { throw new Error('This app\'s server isn\'t responding.'); } };
  const box = ui.certificateBlock(remote(), { client, now: nextClock() });
  await settle();
  assert.match(texts(box).join(' | '), /isn't responding/);
});

test('a recorder saved without a brand shows nothing until a CP Plus dialled in under its ID', async () => {
  const empty = { certificate: async () => ({ approved: '', waiting: [] }) };
  const quiet = ui.certificateBlock(remote({ vendor: 'auto' }), { client: empty, now: nextClock() });
  await settle();
  assert.equal(quiet.hidden, true, 'it may be a Hikvision recorder, which has no certificate');
  assert.equal(quiet.children.length, 0);

  const dialled = { certificate: async () => ({ approved: '', waiting: [{ fingerprint: FP_A, ip: '198.51.100.7', lastSeenAt: 1, attempts: 1 }] }) };
  const shown = ui.certificateBlock(remote({ id: 'c0ffee02', vendor: 'auto' }), { client: dialled, now: nextClock() });
  await settle();
  assert.equal(shown.hidden, false);
  assert.match(texts(shown).join(' | '), /Waiting for your approval/);
});
