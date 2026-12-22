// The live online/offline state of recorders for the integrator fleet view (src/compose/recorder-status.js):
// a recorder at another site is online while its Auto Connect session or ISUP link is up; one on a
// network the server dials is what its last health check found (unknown before any). Fakes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecorderStatus } from '../src/compose/recorder-status.js';
import { createReachabilityLog } from '../src/reachability.js';

const silent = { info() {}, warn() {}, error() {} };
const RECORDERS = Object.freeze([
  { id: 'aaaa0001', vendor: 'hikvision', host: '10.0.0.1' },
  { id: 'aaaa0002', vendor: 'hikvision', host: '10.0.0.2' },
  { id: 'aaaa0003', vendor: 'hikvision', host: '10.0.0.3' },
  { id: 'bbbb0001', vendor: 'cpplus', host: '', registrationId: 'NVR-UP' },
  { id: 'bbbb0002', vendor: 'cpplus', host: '', registrationId: 'NVR-DOWN' },
  { id: 'cccc0001', vendor: 'hikvision', host: '', registrationId: 'ISUP-UP' },
  { id: 'cccc0002', vendor: 'hikvision', host: '', registrationId: 'ISUP-DOWN' },
]);

function build({ isupEnabled = true, isupFails = false } = {}) {
  const reachability = createReachabilityLog({ logger: silent });
  reachability.record(RECORDERS[0], true);
  reachability.record(RECORDERS[1], false);
  const status = createRecorderStatus({
    recorders: async () => RECORDERS,
    reachability,
    cpplus: { registeredSession: (id) => (id === 'NVR-UP' ? {} : null) },
    isup: { enabled: isupEnabled, isConnected: async (id) => { if (isupFails) throw new Error('gateway down'); return id === 'ISUP-UP'; } },
  });
  return status;
}

test('each kind of recorder reports online or offline from its own source; unknown ones are left out', async () => {
  // Act
  const map = await build()(RECORDERS.map((r) => r.id));

  // Assert
  assert.deepEqual(Object.fromEntries([...map].map(([id, s]) => [id, s.online])), {
    aaaa0001: true, aaaa0002: false, bbbb0001: true, bbbb0002: false, cccc0001: true, cccc0002: false,
  });
  assert.equal(map.has('aaaa0003'), false, 'never checked: unknown');
});

test('only the asked recorders are answered', async () => {
  const map = await build()(['bbbb0001']);
  assert.deepEqual([...map.keys()], ['bbbb0001']);
});

test('an ISUP gateway that is off or down leaves its recorders unknown', async () => {
  const off = await build({ isupEnabled: false })(['cccc0001']);
  const down = await build({ isupFails: true })(['cccc0001']);
  assert.equal(off.size, 0);
  assert.equal(down.size, 0);
});
