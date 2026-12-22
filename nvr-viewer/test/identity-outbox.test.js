// The email outbox against the real schema (spec §10.10): enqueue runs in the caller's transaction (a
// rollback leaves no email), bodies are encrypted and bound to their row, the worker claims with
// skip locked, retries with backoff then gives up, never logs links, and erases old bodies.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { seedCatalogue, seedOrg } from './helpers/db-seed.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createOutbox, createOrgSealer, stableMailId } from '../src/identity/email/outbox.js';
import { createOutboxWorker, RETRY_DELAYS_MS } from '../src/identity/email/worker.js';

const MIN = 60_000;
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const LINK = `https://nvr.example.com/#/reset?token=${TOKEN}`;
const master = { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) };

let t; let outbox; let sealer;
let clock = Date.parse('2026-12-22T10:00:00Z');
const now = () => clock;

before(async () => {
  t = await openTestDb();
  await seedCatalogue(t.admin);
  const platform = await seedOrg(t.admin, { slug: 'platform', kind: 'platform', plan: 'internal' });
  const keys = createOrgKeys({ db: t.db, masterKey: master });
  await t.db.system('bootstrap', (q) => keys.createForOrg(q, platform));
  sealer = createOrgSealer({ keys, orgId: platform });
  outbox = createOutbox({ sealer, now });
});
after(() => t.close());

const reset = (to = 'ann@example.com') => ({ to, template: 'reset_password', params: { link: LINK, minutes: 30 } });
const rows = async () => (await t.admin.query('select id, to_email, template, status, attempts, body_ciphertext, last_error, next_attempt_at, sent_at from app.email_outbox order by id')).rows;
const clear = () => t.admin.query('delete from app.email_outbox');

function fakeMailer({ failTimes = 0 } = {}) {
  const sent = [];
  let failures = 0;
  return {
    sent,
    kind: 'fake',
    send: async (mail) => {
      if (failures < failTimes) { failures += 1; throw Object.assign(new Error(`cannot reach for ${mail.to}: ${mail.text}`), { code: 'ECONNREFUSED' }); }
      sent.push(mail);
    },
  };
}

const worker = (mailer, log) => createOutboxWorker({ db: t.systemFor('src/identity/email/worker.js'), sealer, mailer, from: 'NVR <no-reply@x>', now, log });

test('enqueue writes in the caller\'s transaction: a rollback leaves no email', async () => {
  await clear();
  const mail = await outbox.compose(reset());
  await assert.rejects(t.db.system('auth', async (q) => {
    await outbox.enqueue(q, mail);
    throw new Error('the change failed');
  }), /the change failed/);
  assert.equal((await rows()).length, 0);
  await t.db.system('auth', (q) => outbox.enqueue(q, mail));
  const [row] = await rows();
  assert.equal(row.id, mail.id);
  assert.equal(row.status, 'pending');
  assert.equal(row.template, 'reset_password');
});

test('the stored body is encrypted, holds no link, and only decrypts for its own row', async () => {
  const [row] = await rows();
  const raw = Buffer.from(row.body_ciphertext);
  assert.ok(!raw.toString('utf8').includes(TOKEN));
  assert.ok(!raw.toString('latin1').includes('reset'));
  const body = JSON.parse(await sealer.open(row.id, row.body_ciphertext));
  assert.ok(body.text.includes(LINK));
  await assert.rejects(sealer.open('0190f0c0-0000-7000-8000-000000000001', row.body_ciphertext));
});

test('enqueue also takes a plain message, and refuses bad ones', async () => {
  await t.db.system('auth', (q) => outbox.enqueue(q, reset('bob@example.com')));
  assert.equal((await rows()).length, 2);
  await assert.rejects(outbox.compose({ to: 'not an address', template: 'reset_password', params: {} }), TypeError);
  await assert.rejects(outbox.compose({ to: 'a@example.com', template: 'nope', params: {} }), TypeError);
  await assert.rejects(outbox.compose({ ...reset(), params: { link: LINK } }), /bad parameters/);
});

test('a mail with a stable id is queued once, however often it is enqueued', async () => {
  const id = stableMailId('invitation:0190f0c0-0000-7000-8000-00000000000a:abc');
  assert.equal(id, stableMailId('invitation:0190f0c0-0000-7000-8000-00000000000a:abc'));
  assert.notEqual(id, stableMailId('invitation:0190f0c0-0000-7000-8000-00000000000a:abd'));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const first = await outbox.compose(reset(), { id });
  const again = await outbox.compose(reset(), { id });
  assert.equal(first.id, id);
  await t.db.system('auth', (q) => outbox.enqueue(q, first));
  await t.db.system('auth', (q) => outbox.enqueue(q, again));
  assert.equal((await rows()).filter((r) => r.id === id).length, 1);
  await assert.rejects(outbox.compose(reset(), { id: 'not-a-uuid' }), TypeError);
  await t.admin.query('delete from app.email_outbox where id = $1', [id]);
});

test('a tenant transaction cannot write the outbox (nvr_system only)', async () => {
  const mail = await outbox.compose(reset());
  await assert.rejects(t.db.tenant({ userId: null, orgIds: [] }, (q) => outbox.enqueue(q, mail)), /permission denied/);
});

test('the worker sends due mail once, marks it sent, and logs no link', async () => {
  const mailer = fakeMailer();
  const logs = [];
  const w = worker(mailer, { info: (m) => logs.push(m), warn: (m) => logs.push(m) });
  const out = await w.runOnce();
  assert.equal(out.sent, 2);
  assert.deepEqual(mailer.sent.map((m) => m.to).sort(), ['ann@example.com', 'bob@example.com']);
  assert.ok(mailer.sent[0].text.includes(LINK));
  assert.equal(mailer.sent[0].from, 'NVR <no-reply@x>');
  assert.ok((await rows()).every((r) => r.status === 'sent' && r.sent_at));
  assert.equal((await w.runOnce()).sent, 0, 'nothing is sent twice');
  assert.ok(logs.every((m) => !m.includes(TOKEN)));
});

test('a failing send is retried after 1, 5, 30 and 120 minutes, then fails for good', async () => {
  await clear();
  await t.db.system('auth', (q) => outbox.enqueue(q, reset('carl@example.com')));
  const logs = [];
  const mailer = fakeMailer({ failTimes: 99 });
  const w = worker(mailer, { warn: (m) => logs.push(m) });
  const waits = [];
  for (let i = 0; i < 5; i += 1) {
    const out = await w.runOnce();
    const [row] = await rows();
    assert.equal(row.attempts, i + 1);
    if (i < 4) {
      assert.equal(out.retried, 1);
      assert.equal(row.status, 'pending');
      waits.push((new Date(row.next_attempt_at).getTime() - clock) / MIN);
      assert.equal((await w.runOnce()).retried, 0, 'not due yet');
      clock = new Date(row.next_attempt_at).getTime();
    } else {
      assert.equal(out.failed, 1);
      assert.equal(row.status, 'failed');
    }
    assert.equal(row.last_error, 'send failed: ECONNREFUSED');
  }
  assert.deepEqual(waits, RETRY_DELAYS_MS.map((d) => d / MIN));
  assert.ok(logs.length > 0 && logs.every((m) => !m.includes(TOKEN) && !m.includes('carl@')), logs.join('\n'));
});

test('a recovered send goes out on the retry', async () => {
  await clear();
  await t.db.system('auth', (q) => outbox.enqueue(q, reset('dee@example.com')));
  const mailer = fakeMailer({ failTimes: 1 });
  const w = worker(mailer);
  assert.equal((await w.runOnce()).retried, 1);
  clock += MIN;
  assert.equal((await w.runOnce()).sent, 1);
  assert.equal(mailer.sent.length, 1);
});

test('a row claimed by a sender that died is picked up again after its lease', async () => {
  await clear();
  await t.db.system('auth', (q) => outbox.enqueue(q, reset('eve@example.com')));
  await t.admin.query(`update app.email_outbox set status = 'sending', attempts = 1, next_attempt_at = $1::timestamptz`,
    [new Date(clock + 10 * MIN).toISOString()]);
  const mailer = fakeMailer();
  assert.equal((await worker(mailer).runOnce()).sent, 0, 'still leased');
  clock += 10 * MIN;
  assert.equal((await worker(mailer).runOnce()).sent, 1);
});

test('two workers at once never send the same message twice', async () => {
  await clear();
  for (let i = 0; i < 6; i += 1) await t.db.system('auth', (q) => outbox.enqueue(q, reset(`u${i}@example.com`)));
  const mailer = fakeMailer();
  await Promise.all([worker(mailer).runOnce(), worker(mailer).runOnce(), worker(mailer).runOnce()]);
  assert.equal(mailer.sent.length, 6);
  assert.equal(new Set(mailer.sent.map((m) => m.to)).size, 6);
});

test('a body that cannot be decrypted fails at once, with no retry', async () => {
  await clear();
  const mail = await outbox.compose(reset('fay@example.com'));
  await t.db.system('auth', (q) => outbox.enqueue(q, mail));
  await t.admin.query('update app.email_outbox set body_ciphertext = $1', [randomBytes(60)]);
  const out = await worker(fakeMailer()).runOnce();
  assert.equal(out.failed, 1);
  assert.equal((await rows())[0].status, 'failed');
});

test('bodies are erased 7 days after sending', async () => {
  await clear();
  await t.db.system('auth', (q) => outbox.enqueue(q, reset('gus@example.com')));
  const w = worker(fakeMailer());
  await w.runOnce();
  clock += 6 * 24 * 60 * MIN;
  assert.equal((await w.runOnce()).erased, 0);
  clock += 2 * 24 * 60 * MIN;
  assert.equal((await w.runOnce()).erased, 1);
  assert.equal(Buffer.from((await rows())[0].body_ciphertext).length, 0);
});

test('start and stop poll without keeping the process alive', () => {
  const w = worker(fakeMailer());
  w.start(60_000);
  w.start(60_000);
  w.stop();
  w.stop();
});
