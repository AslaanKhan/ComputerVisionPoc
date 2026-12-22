// Mailers (spec §10.10): what actually delivers a rendered message. The outbox worker calls
// mailer.send({ to, from, template, subject, text, html }) and treats a rejection as "try again later".
//
// Only the `dev` mailer exists today: there is no email provider yet. It appends each message to a
// file (mode 0600) and logs one line without the link, e.g.
//   "mail to a…@example.com (reset_password) written to the dev outbox".
//
// The seam for a real provider: createMailer({ kind, adapters }) looks the kind up in the built-in
// adapters plus any passed in, so an SMTP or API provider (SES, Postmark, …) is one more factory
// `(config) => ({ send })`, chosen with NVR_APP_MAIL=<kind>, with no change to the outbox or callers.
import { open, chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';

const FILE_MODE = 0o600;

/**
 * @typedef {{ to: string, from: string, template: string, subject: string, text: string, html: string }} OutgoingMail
 * @typedef {{ kind: string, send: (mail: OutgoingMail) => Promise<void> }} Mailer
 * @typedef {{ kind: string, from: string, devFile: string, log?: { info: (m: string) => void } }} MailConfig
 * @typedef {(config: MailConfig) => Mailer} MailerFactory
 */

/**
 * An address for a log line: first character of the local part, then the domain ("a…@example.com").
 * @param {unknown} email @returns {string}
 */
export function maskEmail(email) {
  const text = String(email ?? '');
  const at = text.lastIndexOf('@');
  if (at < 1) return '(no address)';
  return `${text[0]}…@${text.slice(at + 1).replace(/[^A-Za-z0-9.-]/g, '').slice(0, 100)}`;
}

/**
 * The mail settings from the environment: NVR_APP_MAIL (default dev), NVR_APP_MAIL_FROM, and the dev
 * outbox file NVR_APP_MAIL_DEV_FILE (default <data dir>/mail-outbox.log).
 * @param {Record<string, string|undefined>} env @param {string} dataDir
 * @returns {Omit<MailConfig, 'log'>}
 */
export function readMailConfig(env, dataDir) {
  return Object.freeze({
    kind: String(env.NVR_APP_MAIL ?? '').trim() || 'dev',
    from: String(env.NVR_APP_MAIL_FROM ?? '').trim() || 'NVR Viewer <no-reply@localhost>',
    devFile: String(env.NVR_APP_MAIL_DEV_FILE ?? '').trim() || path.join(dataDir, 'mail-outbox.log'),
  });
}

/** One message as the dev outbox file shows it. @param {OutgoingMail} mail */
const devEntry = (mail) => [
  `===== ${new Date().toISOString()} =====`,
  `From: ${mail.from}`,
  `To: ${mail.to}`,
  `Template: ${mail.template}`,
  `Subject: ${mail.subject}`,
  '',
  mail.text,
  '',
  '',
].join('\n');

/**
 * The dev mailer: appends to a 0600 file (created 0600; tightened if it already existed wider) and logs
 * only the masked address and template.
 * @type {MailerFactory}
 */
export function createDevMailer({ devFile, log }) {
  if (typeof devFile !== 'string' || !devFile) throw new TypeError('the dev mailer needs a file');
  let made = false;
  const send = async (mail) => {
    if (!made) {
      await mkdir(path.dirname(devFile), { recursive: true });
      made = true;
    }
    const handle = await open(devFile, 'a', FILE_MODE);
    try {
      if (process.platform !== 'win32') await chmod(devFile, FILE_MODE);
      await handle.appendFile(devEntry(mail), 'utf8');
    } finally {
      await handle.close();
    }
    log?.info?.(`mail to ${maskEmail(mail.to)} (${mail.template}) written to the dev outbox`);
  };
  return Object.freeze({ kind: 'dev', send });
}

/** The built-in adapters. A provider is added here (or passed in `adapters`) when one is chosen. */
export const BUILT_IN_MAILERS = Object.freeze({ dev: createDevMailer });

/**
 * @param {MailConfig & { adapters?: Record<string, MailerFactory> }} config
 * @returns {Mailer}
 */
export function createMailer({ adapters = {}, ...config }) {
  const all = { ...BUILT_IN_MAILERS, ...adapters };
  const factory = Object.hasOwn(all, config.kind) ? all[config.kind] : null;
  if (!factory) {
    throw new Error(`NVR_APP_MAIL=${String(config.kind).slice(0, 20)} is not a known mailer (known: ${Object.keys(all).join(', ')})`);
  }
  const mailer = factory(config);
  if (!mailer || typeof mailer.send !== 'function') throw new TypeError(`the ${config.kind} mailer has no send()`);
  return mailer;
}
