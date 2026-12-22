// Review fix (2026-12-22): no name may carry a control character (a line break, a tab, an escape code).
// A name ends up in email subjects, audit rows and log lines, where a line break starts a new line. The
// subject of every email is also made one line, for names stored before this rule.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { plainName, withoutControl, NO_CONTROL_MESSAGE } from '../src/identity/names.js';
import { renderTemplate } from '../src/identity/email/templates.js';
import { z } from 'zod';
import { openTenancyDb, makeOrg, actorFor } from './helpers/tenancy-fixture.js';
import { createGroupsService } from '../src/tenancy/groups.js';
import { createRolesService } from '../src/tenancy/roles.js';
import { createSitesService } from '../src/tenancy/sites.js';
import { createOrgsService } from '../src/tenancy/orgs.js';

const BAD = ['Ann\nLee', 'Ann\r\nBcc: x@y.test', 'Ann\tLee', 'Ann\u0000', 'Ann\u001b[31mLee', 'Ann\u0085Lee', 'Ann\u007fLee'];

test('plainName: trimmed, 1..max, and no control characters', () => {
  const schema = plainName(20);
  for (const bad of BAD) {
    const r = schema.safeParse(bad);
    assert.equal(r.success, false, JSON.stringify(bad));
    assert.equal(r.error.issues[0].message, NO_CONTROL_MESSAGE);
  }
  assert.equal(schema.parse('  Zoë Ünal-O\'Brien  '), 'Zoë Ünal-O\'Brien', 'accents and punctuation are fine');
  assert.equal(schema.parse('Ann Lee\n'), 'Ann Lee', 'a trailing line break is trimmed away, not refused');
  assert.equal(schema.safeParse('   ').success, false, 'blank');
  assert.equal(schema.safeParse('x'.repeat(21)).success, false, 'too long');
  assert.equal(withoutControl(z.string().max(5)).safeParse('').success, true, 'withoutControl keeps the inner rules');
});

test('every email subject is one line, whatever the names in it hold', () => {
  const out = renderTemplate('invitation', { link: 'https://x.test/#/invite?token=t', orgName: 'Acme\nCo',
    inviterName: 'Eve\r\nBcc: x@y.test', days: 7 });
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(out.subject), false, JSON.stringify(out.subject));
  assert.equal(out.subject, 'Eve Bcc: x@y.test invited you to Acme Co on NVR Viewer');
});

let t; let w; let actor;
before(async () => {
  t = await openTenancyDb();
  w = await makeOrg(t, 'ctl-biz', { plan: 'enterprise' });
  actor = await actorFor(t, w.org, w.owner);
});
after(() => t.close());

async function refusal(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

test('org, site, group and role names refuse control characters (VALIDATION on name)', async () => {
  const deps = { db: t.db };
  const cases = [
    ['org', () => createOrgsService(deps).patch(actor, { name: 'Acme\nCo' })],
    ['site', () => createSitesService(deps).create(actor, { name: 'Gate\r\nB', timezone: 'Asia/Kolkata' })],
    ['group', () => createGroupsService(deps).create(actor, { name: 'Guards\u0085' })],
    ['role', () => createRolesService(deps).create(actor, { name: 'Desk\tA', permissions: ['live.view'] })],
  ];
  for (const [what, call] of cases) {
    const err = await refusal(call);
    assert.equal(err.code, 'VALIDATION', what);
    assert.equal(JSON.stringify(err.details ?? {}).includes('name'), true, `${what}: ${JSON.stringify(err.details)}`);
  }
});
