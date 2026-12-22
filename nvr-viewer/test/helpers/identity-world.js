// A PGlite database with the identity services wired as the composition root will wire them: the
// platform org and its data key, the outbox, the throttle and the sessions, all on one test clock.
// Used by the recovery and passkey tests (identity lane B).
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './test-db.js';
import { seedCatalogue, seedOrg } from './db-seed.js';
import { createOrgKeys } from '../../src/crypto/org-keys.js';
import { createOutbox, createOrgSealer } from '../../src/identity/email/outbox.js';
import { createThrottle } from '../../src/identity/throttle.js';
import { createSessions } from '../../src/identity/sessions.js';

export const PUBLIC_URL = 'https://nvr.example.com/nvr';
export const START = Date.parse('2026-12-22T10:00:00Z');

/**
 * @returns {Promise<{ t: import('./test-db.js').TestDb, clock: { now: () => number, set: (ms: number) => void,
 *   add: (ms: number) => void }, sealer: any, outbox: any, throttle: any, sessions: any,
 *   mails: () => Promise<{ id: string, to: string, template: string, text: string }[]>,
 *   clearMail: () => Promise<void>, user: (email: string) => Promise<string> }>}
 */
export async function openIdentityWorld() {
  const t = await openTestDb();
  let at = START;
  const clock = { now: () => at, set: (ms) => { at = ms; }, add: (ms) => { at += ms; } };
  await seedCatalogue(t.admin);
  const platform = await seedOrg(t.admin, { slug: 'platform', kind: 'platform', plan: 'internal' });
  const keys = createOrgKeys({ db: t.db, masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  await t.db.system('bootstrap', (q) => keys.createForOrg(q, platform));
  const sealer = createOrgSealer({ keys, orgId: platform });
  const outbox = createOutbox({ sealer, now: clock.now });
  const throttle = createThrottle({ db: t.systemFor('src/identity/throttle.js'), now: clock.now });
  const sessions = createSessions({ sys: t.systemFor('src/identity/sessions.js'), now: clock.now });

  /** Every queued message, decrypted, oldest first. */
  const mails = async () => {
    const { rows } = await t.admin.query('select id, to_email::text as to, template, body_ciphertext from app.email_outbox order by created_at, id');
    const out = [];
    for (const r of rows) out.push({ id: r.id, to: r.to, template: r.template, text: JSON.parse(await sealer.open(r.id, r.body_ciphertext)).text });
    return out;
  };
  const clearMail = async () => { await t.admin.query('delete from app.email_outbox'); };
  const user = async (email) => (await t.admin.query(
    "insert into app.users (email, display_name, email_verified_at) values ($1, 'Test', now()) returning id", [email],
  )).rows[0].id;
  return { t, clock, sealer, outbox, throttle, sessions, mails, clearMail, user };
}

/** The token in a link from an email or an admin. @param {string} text @returns {string} */
export function tokenIn(text) {
  const m = /#\/[a-z-]+\?token=([A-Za-z0-9_-]{43})/.exec(text);
  if (!m) throw new Error('no token link in the text');
  return m[1];
}
