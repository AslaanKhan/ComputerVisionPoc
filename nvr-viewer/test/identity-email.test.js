// Email pieces that need no database (spec §10.10): templates in plain English with escaped HTML,
// token links in the URL fragment, the dev mailer (0600 file, no links in the log) and the mailer seam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderTemplate, TEMPLATE_NAMES, TemplateError, escapeHtml } from '../src/identity/email/templates.js';
import { tokenLink, checkPublicUrl, pageLink } from '../src/identity/email/links.js';
import { createMailer, createDevMailer, maskEmail, readMailConfig } from '../src/identity/email/mailers.js';
import { uuidv7 } from '../src/identity/email/outbox.js';
import { errorCode } from '../src/identity/email/worker.js';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const LINK = `https://nvr.example.com/nvr/#/reset?token=${TOKEN}`;

test('links put the token in the fragment of the public URL', () => {
  assert.equal(tokenLink('https://nvr.example.com/nvr/', 'reset', TOKEN), LINK);
  assert.equal(tokenLink('https://nvr.example.com', 'verify-email', TOKEN), `https://nvr.example.com/#/verify-email?token=${TOKEN}`);
  assert.equal(pageLink('https://nvr.example.com/nvr', 'account'), 'https://nvr.example.com/nvr/#/account');
  assert.throws(() => tokenLink('https://x.example', 'evil', TOKEN), TypeError);
  assert.throws(() => tokenLink('https://x.example', 'reset', 'a b'), TypeError);
  assert.throws(() => checkPublicUrl('javascript:alert(1)'), TypeError);
  assert.throws(() => checkPublicUrl('https://x.example/?a=1'), TypeError);
  assert.throws(() => checkPublicUrl(''), TypeError);
});

test('every template renders a subject, text and HTML in plain English', () => {
  const samples = {
    verify_email: { link: LINK, hours: 24 },
    reset_password: { link: LINK, minutes: 30 },
    password_changed: {},
    email_changed: { newEmail: 'new@example.com' },
    invitation: { link: LINK, orgName: 'MoreYeahs', inviterName: 'Ann', days: 7 },
    new_sign_in: { link: LINK, device: 'Firefox on Windows', ip: '203.0.113.9' },
    mfa_changed: { change: 'an authenticator app was added' },
    account_locked: {},
    support_access: { orgName: 'MoreYeahs', staffName: 'Sam' },
    approval_request: { link: LINK, orgName: 'MoreYeahs', requester: 'Sam', action: 'open the recorder settings' },
    break_glass: { staffName: 'Sam', reason: 'locked out' },
    org_deletion_scheduled: { orgName: 'Acme', dueDate: '21 January 2027', reason: 'contract ended' },
    org_restored: { orgName: 'Acme' },
  };
  assert.deepEqual([...TEMPLATE_NAMES].sort(), Object.keys(samples).sort());
  for (const [name, params] of Object.entries(samples)) {
    const out = renderTemplate(name, params);
    assert.ok(out.subject.length > 5 && out.subject.length < 120, name);
    assert.match(out.text, /NVR Viewer/);
    assert.match(out.html, /^<!doctype html>/);
    if (params.link) {
      assert.ok(out.text.includes(params.link), `${name}: the link is in the text`);
      assert.ok(out.html.includes(escapeHtml(params.link)), `${name}: the link is in the HTML`);
    }
  }
  assert.match(renderTemplate('reset_password', { link: LINK, minutes: 30 }).text, /30 minutes/);
});

test('template parameters are escaped in HTML and checked', () => {
  const out = renderTemplate('invitation', { link: LINK, orgName: '<script>x</script>', inviterName: 'A & B', days: 7 });
  assert.ok(!out.html.includes('<script>'));
  assert.ok(out.html.includes('&lt;script&gt;'));
  assert.ok(out.html.includes('A &amp; B'));
  assert.throws(() => renderTemplate('nope', {}), TemplateError);
  assert.throws(() => renderTemplate('__proto__', {}), TemplateError);
  assert.throws(() => renderTemplate('reset_password', { link: 'javascript:alert(1)', minutes: 30 }), TemplateError);
  assert.throws(() => renderTemplate('reset_password', { link: LINK, minutes: 30, extra: 1 }), TemplateError);
  const err = (() => { try { renderTemplate('reset_password', { link: 'ftp://x', minutes: 30 }); } catch (e) { return e; } return null; })();
  assert.ok(err && !err.message.includes('ftp://x'), 'an error never repeats the parameters');
});

test('the dev mailer appends to a private file and logs no link', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-mail-'));
  try {
    const file = path.join(dir, 'sub', 'mail-outbox.log');
    const lines = [];
    const mailer = createMailer({ kind: 'dev', from: 'NVR <no-reply@x>', devFile: file, log: { info: (m) => lines.push(m) } });
    assert.equal(mailer.kind, 'dev');
    const body = renderTemplate('reset_password', { link: LINK, minutes: 30 });
    await mailer.send({ to: 'ann@example.com', from: 'NVR <no-reply@x>', template: 'reset_password', ...body });
    await mailer.send({ to: 'bob@example.com', from: 'NVR <no-reply@x>', template: 'reset_password', ...body });
    const text = await readFile(file, 'utf8');
    assert.equal(text.split(TOKEN).length - 1, 2, 'both messages, with their links, are in the file');
    assert.match(text, /To: ann@example\.com/);
    assert.deepEqual(lines, [
      'mail to a…@example.com (reset_password) written to the dev outbox',
      'mail to b…@example.com (reset_password) written to the dev outbox',
    ]);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the dev mailer tightens a file that already existed with wider access', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-mail-'));
  try {
    const file = path.join(dir, 'mail-outbox.log');
    await writeFile(file, '', { mode: 0o644 });
    await createDevMailer({ devFile: file }).send({ to: 'a@b.c', from: 'x', template: 't', subject: 's', text: 't', html: '' });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the mailer seam: unknown kinds are refused, and a provider adapter plugs in by name', async () => {
  assert.throws(() => createMailer({ kind: 'smtp', from: 'x', devFile: 'f' }), /NVR_APP_MAIL=smtp is not a known mailer \(known: dev\)/);
  const sent = [];
  const mailer = createMailer({ kind: 'smtp', from: 'x', devFile: 'f', adapters: { smtp: () => ({ kind: 'smtp', send: async (m) => { sent.push(m.to); } }) } });
  await mailer.send({ to: 'a@example.com', from: 'x', template: 't', subject: 's', text: 't', html: '' });
  assert.deepEqual(sent, ['a@example.com']);
  assert.throws(() => createMailer({ kind: 'bad', from: 'x', devFile: 'f', adapters: { bad: () => ({}) } }), /no send/);
});

test('mail settings come from the environment with safe defaults', () => {
  const cfg = readMailConfig({}, '/data');
  assert.equal(cfg.kind, 'dev');
  assert.equal(cfg.devFile, path.join('/data', 'mail-outbox.log'));
  assert.equal(readMailConfig({ NVR_APP_MAIL: 'ses', NVR_APP_MAIL_FROM: 'a@b.c' }, '/d').kind, 'ses');
});

test('helpers: masked addresses, uuidv7 shape and order, safe error codes', () => {
  assert.equal(maskEmail('ann@example.com'), 'a…@example.com');
  assert.equal(maskEmail('nope'), '(no address)');
  const a = uuidv7(1000);
  const b = uuidv7(2000);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(a < b);
  assert.equal(errorCode(Object.assign(new Error('to ann@example.com: https://x/#/reset?token=abc'), { code: 'ECONNREFUSED' })), 'ECONNREFUSED');
  assert.equal(errorCode(new TypeError('secret https://x')), 'TypeError');
  assert.equal(errorCode({ code: 'has spaces and https://x' }), 'Error');
});
