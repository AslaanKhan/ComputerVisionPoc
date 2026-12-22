// Fixes from the independent review of src/policy (2026-12-22): each test names the finding it covers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { can } from '../src/policy/can.js';
import {
  ORG, REF, NOW, ctx, snapshot, user, staff, support, staffUser,
} from './helpers/policy-fixture.js';

const outcome = (d) => (d.allow ? 'ALLOW' : d.code);

test('H1: a platform permission through can() respects the staff scope and the resource', () => {
  const snap = snapshot();
  const listed = user('u-staff', { staff: staff('platform_admin', { orgScope: 'list', orgs: [['org-other', true]] }) });
  const admin = staffUser('platform_admin');
  const cases = [
    ['an org outside the staff list', listed, 'platform.orgs.manage', REF.org, snap, 'NOT_FOUND'],
    ['an org inside the scope', admin, 'platform.orgs.manage', REF.org, snap, 'ALLOW'],
    ['a suspended org can be restored', admin, 'platform.orgs.manage', REF.org,
      snapshot({ org: { status: 'suspended' } }), 'ALLOW'],
    ['a resource without a snapshot', admin, 'platform.orgs.manage', REF.org, null, 'PERMISSION_DENIED'],
    ['platform-wide: no resource, no snapshot', admin, 'platform.features.manage', null, null, 'ALLOW'],
    ['a resource of another org than the snapshot', admin, 'platform.orgs.manage', REF.otherOrgRec, snap, 'NOT_FOUND'],
    ['a resource missing from the tree', admin, 'platform.orgs.read', REF.missingRec, snap, 'NOT_FOUND'],
    ['not staff', user('u-own'), 'platform.orgs.read', REF.org, snap, 'PERMISSION_DENIED'],
  ];
  for (const [name, p, perm, ref, s, want] of cases) assert.equal(outcome(can(p, perm, ref, ctx(), s)), want, name);
  assert.throws(() => can(user('u-own'), 'live.view', REF.cam11, ctx(), null), /snapshot is required/);
});

test('M1 + L1: only an active org lets its own people act; staff in scope still can', () => {
  for (const status of ['suspended', 'pending_deletion', 'suspnded']) {
    const snap = snapshot({ userId: 'u-own', role: 'owner', org: { status } });
    assert.equal(can(user('u-own'), 'ptz.control', REF.cam11, ctx(), snap).code, 'ORG_SUSPENDED', status);
    assert.equal(can(user('u-nobody'), 'live.view', REF.cam11, ctx(), snap).code, 'NOT_FOUND', `${status}: outsider`);
    const entered = staffUser('support', { support: support('enter') });
    assert.equal(outcome(can(entered, 'live.view', REF.cam11, ctx(), snap)), 'ALLOW', `${status}: staff`);
  }
  // A support field on anything but a signed-in staff user is no support session.
  const key = { kind: 'apiKey', apiKey: { id: 'k-1', orgId: ORG.id, scopes: new Set(['live.view']) },
    support: support('enter'), staff: staff('super_admin') };
  const suspended = snapshot({ org: { status: 'suspended' } });
  assert.equal(can(key, 'live.view', REF.cam11, ctx(), suspended).code, 'ORG_SUSPENDED');
  // Nor is an expired session.
  const expired = staffUser('support', { support: support('enter', { expiresAt: NOW }) });
  assert.equal(can(expired, 'live.view', REF.cam11, ctx(), suspended).code, 'NOT_FOUND');
});
