// GET /api/permissions lists only permissions that can mean something here: a platform-only feature's
// permission (the AI lab) only in the platform org, and none for a feature this server has switched off
// (found on the VM, 2026-12-23: "The AI lab" showed in MoreYeahs' role editor though the lab is not deployed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { permissionCatalogue } from '../src/web/permission-routes.js';
import { serverOffFeatures } from '../src/features/server-off.js';

const snapOf = (kind, on = []) => ({ org: { kind }, entitlements: new Map(on.map((k) => [k, { enabled: true }])) });
const keys = (list) => list.map((p) => p.key);

test('a platform-only feature\'s permission is left out for any org but the platform org', () => {
  assert.ok(!keys(permissionCatalogue(snapOf('business'))).includes('lab.use'));
  assert.ok(!keys(permissionCatalogue(null)).includes('lab.use'));
  assert.ok(keys(permissionCatalogue(snapOf('platform', ['ai.lab']))).includes('lab.use'));
});

test('a feature switched off on this server takes its permissions away, even in the platform org', () => {
  const offHere = serverOffFeatures({});
  assert.deepEqual([...offHere], ['ai.lab']);
  assert.ok(!keys(permissionCatalogue(snapOf('platform', ['ai.lab']), { offHere })).includes('lab.use'));
  assert.deepEqual([...serverOffFeatures({ NVR_APP_LAB: '1' })], []);
  // Everything else stays: the list only loses what can't be used here.
  assert.equal(permissionCatalogue(snapOf('business'), { offHere }).length, permissionCatalogue(snapOf('platform', ['ai.lab']), { offHere }).length);
});
