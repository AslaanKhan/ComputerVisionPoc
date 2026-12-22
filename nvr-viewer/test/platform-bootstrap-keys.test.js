// T2.10 on a fresh database: bootstrap makes the platform org's data key, so what is encrypted with it works
// straight away in the real Postgres-mode app: the first Super Admin enrols TOTP (the secret is encrypted with
// the platform key) and an email goes into the outbox (its body is encrypted with the platform key too).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { syncCatalogue } from '../src/policy/sync.js';
import { createBootstrap } from '../src/platform/bootstrap.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createSessions } from '../src/identity/sessions.js';
import { createPasswordHasher } from '../src/identity/passwords.js';
import { totpCodeAt } from '../src/identity/totp.js';
import { CAPABILITY_MODULES } from '../src/server.js';
import { createPostgresStack } from '../src/compose/postgres-stack.js';
import { createApp } from '../src/app.js';
import { CONFIG } from '../src/config.js';

const PASSWORD = 'a long and unusual pass phrase 42';
const EMAIL = 'founder@x.test';
const silent = { info() {}, warn() {}, error() {}, debug() {} };
let t; let orgKeys; let server; let base; let dataDir; let done;

before(async () => {
  t = await openTestDb();
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'),
    masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  const hasher = createPasswordHasher();
  const bootstrap = createBootstrap({ sys: t.systemFor('src/platform/bootstrap.js'), publicUrl: 'http://localhost:8787',
    orgKeys, hasher, sessions: createSessions({ sys: t.systemFor('src/identity/sessions.js') }) });
  const { link } = await bootstrap.prepare({ email: EMAIL, name: 'Founder' });
  done = await bootstrap.complete({ token: new URL(link.replace('/#/', '/')).searchParams.get('token'), password: PASSWORD });

  dataDir = await mkdtemp(path.join(tmpdir(), 'nvr-boot-'));
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  const stack = createPostgresStack({ db: t.db, caps, orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' }, dataDir,
    platformOrgId: done.orgId, authRequired: true, totpForPasskey: true, logger: silent, hasher });
  const { recorders, views, tours, bookmarks, exportNotes } = stack.repos;
  server = createApp({ store: recorders, views, tours, bookmarks, exportNotes, service: {}, media: { status: () => ({ running: false }) },
    publicDir: CONFIG.publicDir, logger: silent, identity: stack.identity, legacyOrgId: null, audit: stack.audit });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await t?.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

/** A fetch client with a cookie jar. */
function client() {
  const jar = new Map();
  return async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Origin: base,
      Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=');
      if (value) jar.set(name, value); else jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  };
}

test('bootstrap leaves the platform org with exactly one data key', async () => {
  const { rows } = await t.admin.query('select version from app.org_keys where org_id = $1', [done.orgId]);
  assert.deepEqual(rows.map((r) => r.version), [1]);
});

test('the first Super Admin signs in and enrols TOTP: the secret is sealed with the platform key', async () => {
  const call = client();
  const signIn = await call('POST', '/api/auth/sign-in', { email: EMAIL, password: PASSWORD });
  assert.equal(signIn.status, 200, signIn.text);
  assert.equal(signIn.body.data.next, 'mfa_setup', 'the platform org requires 2FA');
  const start = await call('POST', '/api/me/mfa/totp', {});
  assert.equal(start.status, 200, start.text);
  const confirm = await call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(start.body.data.secret, Date.now()) });
  assert.equal(confirm.status, 200, confirm.text);
  const me = await call('GET', '/api/me');
  assert.equal(me.status, 200, 'signed in in full once TOTP is confirmed');
  const row = (await t.admin.query('select secret_ciphertext, confirmed_at from app.totp_credentials where user_id = $1', [done.userId])).rows[0];
  assert.ok(row.confirmed_at);
  assert.ok(!Buffer.from(row.secret_ciphertext).toString('latin1').includes(start.body.data.secret), 'never stored in the clear');
});

test('an email goes into the outbox, its body sealed with the platform key', async () => {
  const before = (await t.admin.query('select count(*)::int as n from app.email_outbox')).rows[0].n;
  const res = await client()('POST', '/api/auth/forgot', { email: EMAIL });
  assert.ok(res.status === 200 || res.status === 202, res.text);
  const rows = (await t.admin.query('select to_email::text as to_email, template, body_ciphertext from app.email_outbox order by id')).rows;
  assert.equal(rows.length, before + 1, 'one mail queued');
  const mail = rows.at(-1);
  assert.equal(mail.to_email, EMAIL);
  assert.ok(!Buffer.from(mail.body_ciphertext).toString('latin1').includes('/#/'), 'the link is not in the clear');
});
