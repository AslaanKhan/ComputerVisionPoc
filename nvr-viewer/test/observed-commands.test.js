// CP Plus commands never seen from a real client stay switched off (parity plan step 0.1): the
// service refuses them before any session is opened, and tells the page which settings it may offer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNvrService } from '../src/nvr-service.js';
import {
  CPPLUS_OBSERVED, NOT_OBSERVED_REASON, assertAllowed, isAllowed, settingsFeatures, settingsWriteAccess,
} from '../src/drivers/observed-commands.js';

const CPPLUS = Object.freeze({ id: 'c0ffee01', updatedAt: 't1', vendor: 'cpplus', host: '192.0.2.10', rtspPort: 554, username: 'u', password: 'p' });
const noIsup = { enabled: false, playbackReady: async () => false };

/** A CP Plus session that answers reads and records every command it is given. */
function recordingSession() {
  const sent = [];
  const tables = { General: { MachineName: 'NVR' }, NTP: { Enable: true, Address: 'pool.ntp.org', Port: 123, UpdatePeriod: 60 } };
  return {
    sent,
    rpc: async (method, params) => {
      sent.push(method);
      if (method === 'configManager.getConfig') return { result: true, params: { table: tables[params.name] } };
      return { result: true };
    },
  };
}

function cpplusService() {
  const session = recordingSession();
  let acquired = 0;
  const cpplus = {
    acquire: async () => { acquired += 1; return session; },
    registeredSession: () => null, release() {}, openOnce: async () => session, dropSession: () => 'session',
  };
  const service = createNvrService({ cpplus, isup: noIsup, probe: async () => false, fingerprint: async () => null });
  return { service, session, acquiredCount: () => acquired };
}

test('every unobserved CP Plus write starts switched off', () => {
  assert.deepEqual(Object.values(CPPLUS_OBSERVED), [false, false, false, false, false]);
  assert.ok(Object.isFrozen(CPPLUS_OBSERVED));
});

test('only CP Plus is gated; other brands are always allowed', () => {
  assert.equal(isAllowed('hikvision', 'ntp'), true);
  assert.equal(isAllowed('dahua', 'ptz'), true);
  assert.equal(isAllowed('cpplus', 'ntp'), false);
  assert.equal(isAllowed('cpplus', 'ntp', { ...CPPLUS_OBSERVED, ntp: true }), true);
  assert.throws(() => isAllowed('cpplus', 'reboot'), /Unknown CP Plus feature/);
});

test('assertAllowed throws a clear "not available yet" error', () => {
  assert.throws(() => assertAllowed('cpplus', ['deviceName']), (err) => err.code === 'NOT_SUPPORTED' && err.message === NOT_OBSERVED_REASON);
  assert.doesNotThrow(() => assertAllowed('hikvision', ['deviceName', 'ntp']));
  assert.doesNotThrow(() => assertAllowed('cpplus', []));
});

test('settingsFeatures names what a patch would write', () => {
  assert.deepEqual(settingsFeatures({ deviceName: 'x' }), ['deviceName']);
  assert.deepEqual(settingsFeatures({ ntp: { enable: true } }), ['ntp']);
  assert.deepEqual(settingsFeatures({ deviceName: 'x', ntp: {} }), ['deviceName', 'ntp']);
  assert.deepEqual(settingsFeatures({}), []);
  assert.deepEqual(settingsFeatures(null), []);
});

test('settingsWriteAccess tells the page what it may offer, with the reason', () => {
  assert.deepEqual(settingsWriteAccess('hikvision'), { deviceName: true, ntp: true, reason: '' });
  assert.deepEqual(settingsWriteAccess('cpplus'), { deviceName: false, ntp: false, reason: NOT_OBSERVED_REASON });
  assert.equal(settingsWriteAccess('cpplus', { ...CPPLUS_OBSERVED, deviceName: true }).reason, NOT_OBSERVED_REASON, 'partly off still explains');
});

test('CP Plus settings, rename and camera writes are refused before any session is opened', async () => {
  const { service, session, acquiredCount } = cpplusService();
  const refused = (err) => err.code === 'NOT_SUPPORTED' && /Not available yet/.test(err.message);
  await assert.rejects(service.setSettings(CPPLUS, { deviceName: 'Shop' }), refused);
  await assert.rejects(service.setSettings(CPPLUS, { ntp: { enable: false } }), refused);
  await assert.rejects(service.renameCamera(CPPLUS, 1, 'Door'), refused);
  await assert.rejects(service.setCameraConfig(CPPLUS, 1, { enabled: true }), refused);
  assert.equal(acquiredCount(), 0, 'no session was opened for a refused write');
  assert.deepEqual(session.sent, []);
});

test('CP Plus settings still read, marked read-only', async () => {
  const { service, session } = cpplusService();
  const settings = await service.getSettings(CPPLUS);
  assert.equal(settings.deviceName, 'NVR');
  assert.deepEqual(settings.writeAccess, { deviceName: false, ntp: false, reason: NOT_OBSERVED_REASON });
  assert.ok(session.sent.every((m) => m === 'configManager.getConfig'), 'reads only');
});

test('CP Plus PTZ: every camera reports "cannot move" and nothing is sent', async () => {
  const { service, session } = cpplusService();
  assert.deepEqual(await service.ptzCapabilities(CPPLUS, 1), { move: false, zoom: false });
  await assert.rejects(service.ptzMove(CPPLUS, 1, { pan: 1, tilt: 0, zoom: 0 }), { code: 'NOT_SUPPORTED' });
  assert.deepEqual(session.sent, []);
});
