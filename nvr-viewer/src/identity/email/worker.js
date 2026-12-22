// The outbox worker (spec §10.10). Every 5 s it:
//   1. claims due rows in one short transaction, under an advisory lock and with `for update skip
//      locked`, so two app processes never take the same row: status 'sending', attempts + 1, and a
//      10-minute lease (a row whose sender died is picked up again when the lease runs out);
//   2. decrypts and sends each one outside any transaction;
//   3. marks it 'sent', or puts it back with a backoff of 1 min, 5 min, 30 min, 2 h, then 'failed';
//   4. erases the bodies of messages sent (or failed) more than 7 days ago.
// Errors stored in last_error and logged are fixed words plus an error code: never the message, the
// address in full, or a link. Uses db.system('outbox') (SYSTEM_CALLERS: src/identity/email/worker.js).
import { maskEmail } from './mailers.js';

const MIN = 60_000;
/** The waits after the 1st, 2nd, 3rd and 4th failed attempt; after the 5th the message has failed. */
export const RETRY_DELAYS_MS = Object.freeze([MIN, 5 * MIN, 30 * MIN, 120 * MIN]);
const LEASE_MS = 10 * MIN;
const KEEP_BODY_MS = 7 * 24 * 60 * MIN;
const BATCH = 20;
export const POLL_MS = 5000;
const CODE = /^[A-Za-z0-9_.-]{1,40}$/;

const CLAIM = `update app.email_outbox set status = 'sending', attempts = attempts + 1, next_attempt_at = $2::timestamptz
  where id in (select id from app.email_outbox
    where status in ('pending', 'sending') and next_attempt_at <= $1::timestamptz
    order by next_attempt_at limit $3 for update skip locked)
  returning id, to_email, template, body_ciphertext, attempts`;

/** A short, safe description of a send error. @param {unknown} err @returns {string} */
export function errorCode(err) {
  const e = /** @type {any} */ (err);
  for (const value of [e?.code, e?.name]) if (typeof value === 'string' && CODE.test(value)) return value;
  return 'Error';
}

const iso = (t) => new Date(t).toISOString();

/**
 * @param {{
 *   db: import('../../db/tx.js').SystemDb, // systemFor('src/identity/email/worker.js')
 *   sealer: import('./outbox.js').Sealer,
 *   mailer: import('./mailers.js').Mailer,
 *   from: string,
 *   now?: () => number,
 *   log?: { info?: (m: string) => void, warn?: (m: string) => void },
 *   retryDelaysMs?: readonly number[],
 * }} options
 */
export function createOutboxWorker({ db, sealer, mailer, from, now = Date.now, log, retryDelaysMs = RETRY_DELAYS_MS }) {
  if (!db || typeof db.system !== 'function') throw new TypeError('the outbox worker needs a db with system()');
  if (!mailer || typeof mailer.send !== 'function') throw new TypeError('the outbox worker needs a mailer');

  const claim = () => db.system('outbox', async (q) => {
    const { rows: [{ got }] } = await q.query("select pg_try_advisory_xact_lock(hashtext('nvr:email-outbox')) as got");
    if (!got) return [];
    const t = now();
    return (await q.query(CLAIM, [iso(t), iso(t + LEASE_MS), BATCH])).rows;
  });

  const markSent = (id) => db.system('outbox', (q) => q.query(
    "update app.email_outbox set status = 'sent', sent_at = $2::timestamptz, last_error = null where id = $1", [id, iso(now())],
  ));

  /** @returns {Promise<'retried'|'failed'>} */
  const markFailed = async (row, code, permanent) => {
    const failed = permanent || row.attempts > retryDelaysMs.length;
    const next = failed ? now() : now() + retryDelaysMs[row.attempts - 1];
    await db.system('outbox', (q) => q.query(
      'update app.email_outbox set status = $2, next_attempt_at = $3::timestamptz, last_error = $4 where id = $1',
      [row.id, failed ? 'failed' : 'pending', iso(next), `send failed: ${code}`],
    ));
    log?.warn?.(`mail to ${maskEmail(row.to_email)} (${row.template}) ${failed ? 'failed for good' : 'will be retried'}: ${code}`);
    return failed ? 'failed' : 'retried';
  };

  /** @returns {Promise<'sent'|'retried'|'failed'>} */
  const deliver = async (row) => {
    let body;
    try {
      body = JSON.parse(await sealer.open(row.id, row.body_ciphertext));
    } catch (err) {
      return markFailed(row, `body unreadable (${errorCode(err)})`, true);
    }
    try {
      await mailer.send({ to: row.to_email, from, template: row.template, subject: body.subject, text: body.text, html: body.html });
    } catch (err) {
      return markFailed(row, errorCode(err), false);
    }
    await markSent(row.id);
    return 'sent';
  };

  const erase = () => db.system('outbox', async (q) => (await q.query(
    `update app.email_outbox set body_ciphertext = '\\x'::bytea
      where status in ('sent', 'failed') and coalesce(sent_at, next_attempt_at) < $1::timestamptz
        and length(body_ciphertext) > 0`, [iso(now() - KEEP_BODY_MS)],
  )).rowCount);

  /** One round. @returns {Promise<{ sent: number, retried: number, failed: number, erased: number }>} */
  const runOnce = async () => {
    const counts = { sent: 0, retried: 0, failed: 0, erased: 0 };
    for (const row of await claim()) counts[await deliver(row)] += 1;
    counts.erased = await erase();
    return counts;
  };

  let timer = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runOnce();
    } catch (err) {
      log?.warn?.(`email outbox round failed: ${errorCode(err)}`);
    } finally {
      running = false;
    }
  };

  /** Starts polling (the timer does not keep the process alive). */
  const start = (intervalMs = POLL_MS) => {
    if (timer) return;
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  };
  const stop = () => { if (timer) clearInterval(timer); timer = null; };

  return Object.freeze({ runOnce, start, stop });
}
