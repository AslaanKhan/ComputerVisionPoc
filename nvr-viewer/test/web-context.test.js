import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequestContexts, LEGACY_PRINCIPAL } from '../src/web/context.js';
import { legacySnapshot } from '../src/web/legacy-snapshot.js';
import { can } from '../src/policy/can.js';
import { PERMISSION_KEYS } from '../src/policy/permissions.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const fakeReq = (ip = '127.0.0.1') => ({ socket: { remoteAddress: ip }, headers: {} });
const featureOn = (snap, key) => snap.entitlements.get(key)?.enabled === true;

test('the legacy snapshot takes the switchable features from today\'s server flags', () => {
  // Act
  const off = legacySnapshot({ now: NOW });
  const on = legacySnapshot({ now: NOW, rpcConsole: true, cpplusWrites: true, lab: true });

  // Assert
  for (const key of ['tools.rpcConsole', 'settings.writeCpplus', 'ai.lab']) {
    assert.equal(featureOn(off, key), false, `${key} off by default`);
    assert.equal(featureOn(on, key), true, `${key} on with its flag`);
  }
  assert.equal(featureOn(off, 'tools.diagnostics'), true, 'diagnostics stay on, as today');
});

test('the legacy principal may use every permission but the AI lab (its flag) and support approvals', () => {
  // Arrange
  const snap = legacySnapshot({ now: NOW });
  const ctx = { now: NOW, ip: '127.0.0.1', requestId: 'r1' };

  // Act
  const refused = PERMISSION_KEYS.filter((perm) => !can(LEGACY_PRINCIPAL, perm, null, ctx, snap).allow);

  // Assert
  // The internal plan manages customer orgs (customers.manage) but has no support approval
  // workflow for the platform org; no route of today uses support.approve.
  assert.deepEqual(refused, ['support.approve', 'lab.use']);
  assert.equal(can(LEGACY_PRINCIPAL, 'lab.use', null, ctx, legacySnapshot({ now: NOW, lab: true })).allow, true);
});

test('the legacy snapshot is one active platform org with no limits', () => {
  const snap = legacySnapshot({ now: NOW });
  assert.equal(snap.org.kind, 'platform');
  assert.equal(snap.org.status, 'active');
  assert.equal(snap.entitlements.get('limit.recorders').limit, null);
  assert.ok(Object.isFrozen(snap));
});

test('each request gets the legacy principal, the snapshot, its address and an id', () => {
  // Arrange
  const contexts = createRequestContexts({ features: { rpcConsole: true }, now: () => NOW });

  // Act
  const a = contexts.forRequest(fakeReq('10.0.0.5'));
  const b = contexts.forRequest(fakeReq());

  // Assert
  assert.equal(a.principal, LEGACY_PRINCIPAL);
  assert.equal(a.principal.kind, 'legacy');
  assert.equal(a.snap, contexts.snapshot);
  assert.equal(a.ip, '10.0.0.5');
  assert.equal(a.now, NOW);
  assert.ok(a.requestId && a.requestId !== b.requestId);
  assert.ok(Object.isFrozen(a));
});

test('ctx.can answers for this request\'s principal and snapshot', () => {
  const contexts = createRequestContexts({ features: {}, now: () => NOW });
  const ctx = contexts.forRequest(fakeReq());
  assert.equal(ctx.can('recorders.read', null).allow, true);
  assert.equal(ctx.can('lab.use', null).code, 'NOT_IN_PLAN');
  assert.throws(() => ctx.can('no.such.permission', null), /unknown permission/);
});

test('the legacy principal is frozen and cannot be turned into another kind', () => {
  assert.ok(Object.isFrozen(LEGACY_PRINCIPAL));
  assert.throws(() => { 'use strict'; LEGACY_PRINCIPAL.kind = 'user'; });
});
