import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessFlags, cameraErrorText, scanSummary } from '../public/js/qr-scan-copy.js';
import { parseRecorderQr } from '../public/js/qr-parse.js';

test('scanSummary for a Hikvision label: facts, how it connects (ISUP) and a reminder to check', () => {
  // Arrange
  const parsed = parseRecorderQr('www.hik-connect.com\r\nJ13218363\r\nABCDEF\r\nDS-7608NI-K2');

  // Act
  const summary = scanSummary(parsed);

  // Assert
  assert.equal(summary.kind, 'found');
  assert.deepEqual(summary.rows.map(([label]) => label), ['Brand', 'Serial number', 'Model', 'Verification code']);
  assert.ok(summary.rows.some(([, value]) => value === 'J13218363'));
  assert.ok(summary.notes.some((n) => /ISUP/.test(n)));
  assert.ok(summary.notes.some((n) => /nothing is saved/i.test(n)));
  assert.ok(summary.notes.some((n) => /compare/i.test(n)), 'an inferred format asks to compare with the label');
});

test('scanSummary for a CP Plus code says it connects with Auto Connect', () => {
  const summary = scanSummary(parseRecorderQr('{SN:6J0123ABCD12345,DT:CP-UNR-4K2082-V2}'));
  assert.equal(summary.kind, 'found');
  assert.ok(summary.notes.some((n) => /Auto Connect/.test(n)));
  assert.ok(!summary.rows.some(([label]) => label === 'Verification code'));
});

test('scanSummary for unreadable text asks the person to pick the serial, and shows the raw text', () => {
  const summary = scanSummary(parseRecorderQr('Model: XYZ-100 / ID: Q7W8E9R0T1'));
  assert.equal(summary.kind, 'pick');
  assert.ok(summary.candidates.includes('Q7W8E9R0T1'));
  assert.equal(summary.raw, 'Model: XYZ-100 / ID: Q7W8E9R0T1');
});

test('scanSummary for a link without a serial, or nothing at all, explains what to do', () => {
  const link = scanSummary(parseRecorderQr('https://example.com/share/AbCdEf0123'));
  const empty = scanSummary(parseRecorderQr(''));
  assert.equal(link.kind, 'none');
  assert.match(link.title, /link/i);
  assert.equal(empty.kind, 'none');
  assert.ok(empty.notes.some((n) => /type/i.test(n)));
});

test('scanSummary mentions a cut text', () => {
  const summary = scanSummary(parseRecorderQr(`J13218363 ${'x'.repeat(600)}`));
  assert.ok(summary.notes.some((n) => /long/i.test(n)));
});

test('cameraErrorText explains each camera problem in plain words, with the photo fallback', () => {
  for (const name of ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError', 'Whatever']) {
    const text = cameraErrorText({ name });
    assert.match(text, /photo/i, name);
  }
  assert.match(cameraErrorText({ name: 'NotAllowedError' }), /allow/i);
  assert.match(cameraErrorText({ name: 'insecure' }), /https/i);
});

test('scanSummary bases the "how it connects" note on whether this app takes that kind of connection', () => {
  // Arrange
  const hik = parseRecorderQr('J13218363\r\nABCDEF');
  const cp = parseRecorderQr('{SN:6J0123ABCD12345}');

  // Act
  const hikOff = scanSummary(hik, { isupOn: false });
  const hikOn = scanSummary(hik, { isupOn: true });
  const cpOff = scanSummary(cp, { autoConnectOn: false });
  const unknown = scanSummary(hik);

  // Assert
  assert.ok(hikOff.notes.some((n) => /turned off in this app/i.test(n) && /ISUP/.test(n)));
  assert.ok(!hikOff.notes.some((n) => /make up an ISUP key/i.test(n)));
  assert.ok(hikOn.notes.some((n) => /make up an ISUP key/i.test(n)));
  assert.ok(cpOff.notes.some((n) => /turned off in this app/i.test(n) && /Auto Connect/.test(n)));
  assert.ok(unknown.notes.some((n) => /ISUP/.test(n)), 'not known yet: the usual note');
});

test('accessFlags reads /api/status listeners into on/off, and "not known" when the server did not say', () => {
  assert.deepEqual(accessFlags({ isup: { enabled: true, port: 7660 }, autoConnect: { enabled: false, port: null } }), { isupOn: true, autoConnectOn: false });
  assert.deepEqual(accessFlags({ isup: { enabled: true, port: null }, autoConnect: null }), { isupOn: false, autoConnectOn: undefined });
  assert.deepEqual(accessFlags(null), { isupOn: undefined, autoConnectOn: undefined });
});
