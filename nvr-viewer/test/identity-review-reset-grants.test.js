// Security review (finding 4): an org admin's reset link must not open an account that another org relies
// on. Membership elsewhere was refused already; a live grant to the person in another org (something
// shared with them by name) is reliance too, so it is refused the same way: MEMBER_ELSEWHERE. A grant that
// was revoked or has run out is not.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor, addMember } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, PUBLIC_URL } from './helpers/invitation-world.js';
import { ownerRole } from './helpers/db-seed.js';
import { createRecovery } from '../src/identity/recovery.js';
import { createMemberResetLinks } from '../src/identity/member-reset.js';

let w; let t; let acme; let other; let resets;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-g');
  other = await makeOrg(t, 'other-g');
  const recovery = createRecovery({ sys: t.systemFor('src/identity/recovery.js'), outbox: w.outbox, throttle: w.throttle,
    sessions: w.sessions, publicUrl: PUBLIC_URL });
  resets = createMemberResetLinks({ db: t.db, recovery, audit: { write: async () => {} } });
});
after(() => t.close());

async function outcome(userId) {
  try {
    await resets.issue(await actorFor(t, acme.org, acme.admin, { now: Date.now() }), userId);
    return 'issued';
  } catch (err) { return err.code; }
}

const grantIn = async (org, userId, extra = '') => (await t.admin.query(`insert into app.grants
  (org_id, subject_type, subject_user_id, role_id, created_by, resource_type ${extra ? ', valid_until, revoked_at' : ''})
  values ($1, 'user', $2, $3, $2, 'org' ${extra}) returning id`, [org, userId, await ownerRole(t.admin)])).rows[0].id;

test('someone another org shares with by name is refused: MEMBER_ELSEWHERE', async () => {
  const shared = await addMember(t.admin, acme.org, 'shared@example.com', 'viewer');
  assert.equal(await outcome(shared), 'issued', 'only a member here so far');
  const grant = await grantIn(other.org, shared);
  assert.equal(await outcome(shared), 'MEMBER_ELSEWHERE');
  await t.admin.query('update app.grants set revoked_at = now() where id = $1', [grant]);
  assert.equal(await outcome(shared), 'issued', 'a revoked grant is no reliance');
});

test('a grant that has run out is no reliance; one of this org is none either', async () => {
  const lapsed = await addMember(t.admin, acme.org, 'lapsed@example.com', 'viewer');
  await grantIn(other.org, lapsed, ", now() - interval '1 day', null");
  await grantIn(acme.org, lapsed);
  assert.equal(await outcome(lapsed), 'issued');
});
