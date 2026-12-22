// The email outbox (spec §10.10): a message is rendered, encrypted and written to app.email_outbox in
// the SAME transaction as the action that sends it, so an invitation or reset is never "sent" for a
// change that rolled back. worker.js delivers the rows later.
//
//   const mail = await outbox.compose({ to, template, params });   // before the transaction
//   await db.system('auth', async (q) => { …the change…; await outbox.enqueue(q, mail); });
//
// compose() renders and encrypts. Encryption may have to load the platform org's data key, which on
// PGlite (one connection) must not happen inside another open transaction (see src/crypto/org-keys.js),
// so compose first. enqueue(q, { to, template, params }) also works and composes inline: fine on a
// real pool. The body is encrypted with the platform org's data key, bound to its own row
// (AAD "nvr:field:<platform org>:email_outbox:<row id>:body_ciphertext"), because links carry tokens.
//
// enqueue only INSERTs into app.email_outbox, which only nvr_system may write: the caller's q must be
// a system transaction (identity modules use db.system('auth')).
//
// Idempotency: compose(message, { id: stableMailId(key) }) gives a mail an id derived from a key (for an
// invitation: its id and token hash). enqueue ignores a row whose id is already queued, so enqueueing the
// same mail twice (a retry after the caller's own commit) never sends it twice.
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { renderTemplate, TEMPLATE_NAMES } from './templates.js';

const PLACE_TABLE = 'email_outbox';
const PLACE_COLUMN = 'body_ciphertext';
const MAX_BODY_CHARS = 200_000;

const messageSchema = z.object({
  to: z.email().max(254),
  template: z.enum(/** @type {[string, ...string[]]} */ (TEMPLATE_NAMES)),
  params: z.record(z.string(), z.unknown()).default({}),
}).strict();

/**
 * @typedef {{ to: string, template: string, params?: Record<string, unknown> }} MailMessage
 * @typedef {{ id: string, to: string, template: string, body: Buffer }} ComposedMail
 * @typedef {{ seal: (id: string, text: string) => Promise<Buffer>, open: (id: string, blob: Uint8Array) => Promise<string> }} Sealer
 */

/**
 * A UUID version 7 (time-ordered, like the database's uuidv7()), so the row id is known before the
 * insert and can go into the body's AAD.
 * @param {number} [ms] @returns {string}
 */
export function uuidv7(ms = Date.now()) {
  const b = randomBytes(16);
  b.writeUIntBE(Math.max(0, Math.floor(ms)) % 2 ** 48, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A UUID (version 8, RFC 9562) derived from a key: the same key always gives the same id.
 * @param {string} key @returns {string}
 */
export function stableMailId(key) {
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('stableMailId needs a key');
  const b = createHash('sha256').update(`nvr:mail:${key}`, 'utf8').digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Encrypts outbox bodies with one org's data key (the platform org's).
 * @param {{ keys: import('../../crypto/org-keys.js').OrgKeys, orgId: string }} options
 * @returns {Sealer}
 */
export function createOrgSealer({ keys, orgId }) {
  if (!keys || typeof keys.encryptField !== 'function') throw new TypeError('the sealer needs the org keys service');
  const place = (id) => ({ table: PLACE_TABLE, rowId: id, column: PLACE_COLUMN });
  return Object.freeze({
    seal: (id, text) => keys.encryptField(orgId, place(id), text),
    open: async (id, blob) => (await keys.decryptField(orgId, place(id), blob)).toString('utf8'),
  });
}

/** Composed mails, so enqueue can tell one from a plain message. */
const composed = new WeakSet();

/**
 * @param {{ sealer: Sealer, now?: () => number }} options
 */
export function createOutbox({ sealer, now = Date.now }) {
  if (!sealer || typeof sealer.seal !== 'function') throw new TypeError('the outbox needs a sealer');

  /**
   * Renders and encrypts one message. Throws a TemplateError or a validation error for bad input.
   * @param {MailMessage} message
   * @param {{ id?: string }} [options]  id: a fixed row id (stableMailId) so a repeat enqueue is ignored
   * @returns {Promise<ComposedMail>}
   */
  const compose = async (message, { id: fixedId } = {}) => {
    if (fixedId !== undefined && (typeof fixedId !== 'string' || !UUID.test(fixedId))) throw new TypeError('a mail id is a uuid');
    const parsed = messageSchema.safeParse(message);
    if (!parsed.success) throw new TypeError(`bad email message: ${[...new Set(parsed.error.issues.map((i) => i.path[0] ?? '(message)'))].join(', ')}`);
    const { to, template, params } = parsed.data;
    const rendered = renderTemplate(template, params);
    const text = JSON.stringify(rendered);
    if (text.length > MAX_BODY_CHARS) throw new RangeError('email body too long');
    const id = fixedId ?? uuidv7(now());
    const mail = Object.freeze({ id, to, template, body: await sealer.seal(id, text) });
    composed.add(mail);
    return mail;
  };

  /**
   * Writes the message in the caller's (nvr_system) transaction; it is sent once that commits.
   * @param {import('../../db/tx.js').Queryable} q
   * @param {ComposedMail|MailMessage} mailOrMessage
   * @returns {Promise<{ id: string }>}
   */
  const enqueue = async (q, mailOrMessage) => {
    if (!q || typeof q.query !== 'function') throw new TypeError('enqueue needs the caller\'s transaction');
    const mail = composed.has(/** @type {object} */ (mailOrMessage)) ? /** @type {ComposedMail} */ (mailOrMessage) : await compose(/** @type {MailMessage} */ (mailOrMessage));
    await q.query(`insert into app.email_outbox (id, to_email, template, body_ciphertext, next_attempt_at)
      values ($1, $2, $3, $4, $5::timestamptz) on conflict (id) do nothing`, [mail.id, mail.to, mail.template, mail.body, new Date(now()).toISOString()]);
    return { id: mail.id };
  };

  return Object.freeze({ compose, enqueue });
}
