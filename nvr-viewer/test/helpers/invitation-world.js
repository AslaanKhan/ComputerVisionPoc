// The tenancy schema (real catalogue) plus the identity pieces invitations use: the platform org's data
// key, the outbox, the throttle and the sessions. Used by the invitation tests (identity lane B).
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTenancyDb } from './tenancy-fixture.js';
import { seedOrg } from './db-seed.js';
import { createOrgKeys } from '../../src/crypto/org-keys.js';
import { createOutbox, createOrgSealer } from '../../src/identity/email/outbox.js';
import { createThrottle } from '../../src/identity/throttle.js';
import { createSessions } from '../../src/identity/sessions.js';

export { PUBLIC_URL, tokenIn } from './identity-world.js';

/** A fast stand-in for argon2id (the hash itself is tested in identity-passwords). */
const fakePhc = (pw) => `$test${Buffer.from(pw).toString('base64url')}`;
export const FAST_HASHER = Object.freeze({ hash: async (pw) => fakePhc(pw), verify: async (phc, pw) => phc === fakePhc(pw) });

/**
 * @returns {Promise<{ t: any, outbox: any, sealer: any, throttle: any, sessions: any,
 *   mails: () => Promise<{ id: string, to: string, template: string, text: string }[]>,
 *   clearMail: () => Promise<void> }>}
 */
export async function openInvitationWorld() {
  const t = await openTenancyDb();
  const platform = await seedOrg(t.admin, { slug: 'platform', kind: 'platform', plan: 'internal' });
  const keys = createOrgKeys({ db: t.db, masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  await t.db.system('bootstrap', (q) => keys.createForOrg(q, platform));
  const sealer = createOrgSealer({ keys, orgId: platform });
  const outbox = createOutbox({ sealer });
  const throttle = createThrottle({ db: t.systemFor('src/identity/throttle.js') });
  const sessions = createSessions({ sys: t.systemFor('src/identity/sessions.js') });
  const mails = async () => {
    const { rows } = await t.admin.query(`select id, to_email::text as to, template, body_ciphertext
      from app.email_outbox order by created_at, id`);
    const out = [];
    for (const r of rows) out.push({ id: r.id, to: r.to, template: r.template, text: JSON.parse(await sealer.open(r.id, r.body_ciphertext)).text });
    return out;
  };
  const clearMail = async () => { await t.admin.query('delete from app.email_outbox'); };
  return { t, outbox, sealer, throttle, sessions, mails, clearMail };
}
