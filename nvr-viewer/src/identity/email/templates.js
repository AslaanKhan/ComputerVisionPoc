// Email templates (spec §10.10), in plain English. Each template checks its parameters (zod), then
// gives { subject, text, html }. Every parameter is HTML-escaped in the HTML part. Links carry tokens,
// so a rendered message is only ever stored encrypted (outbox.js) and never logged.
import { z } from 'zod';
import { oneLine } from '../names.js';

const APP = 'NVR Viewer';
const link = z.url({ protocol: /^https?$/ }).max(2000);
const short = z.string().min(1).max(200);
const optionalShort = z.string().max(200).optional();

const SIGN_OFF = `\n\nIf you have questions, reply to the person who manages your ${APP} account.\n\n${APP}`;
const NOT_YOU = 'If this was not you, reset your password straight away and tell the person who manages your account.';

/** @param {unknown} value @returns {string} */
export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

/**
 * One message from paragraphs; a paragraph may be { link, label } for a button-like link.
 * @param {string} subject @param {(string|{ link: string, label: string })[]} parts
 */
function message(subject, parts) {
  const text = parts.map((p) => (typeof p === 'string' ? p : `${p.label}:\n${p.link}`)).join('\n\n') + SIGN_OFF;
  const body = parts.map((p) => (typeof p === 'string'
    ? `<p>${escapeHtml(p)}</p>`
    : `<p><a href="${escapeHtml(p.link)}">${escapeHtml(p.label)}</a></p><p style="font-size:12px;color:#555">Or paste this link into your browser: ${escapeHtml(p.link)}</p>`)).join('\n');
  const html = `<!doctype html><html><body style="font-family:sans-serif;line-height:1.5">\n${body}\n<p>${escapeHtml(APP)}</p></body></html>`;
  return Object.freeze({ subject: oneLine(subject), text, html });
}

const when = (p) => (p.when ? ` on ${p.when}` : '');

/** @type {Record<string, { params: z.ZodType, render: (p: any) => ReturnType<typeof message> }>} */
const TEMPLATES = {
  verify_email: {
    params: z.object({ link, hours: z.number().int().positive() }).strict(),
    render: (p) => message(`Confirm your new email address for ${APP}`, [
      `Someone asked to use this address for an ${APP} account. Your account keeps its old address until you confirm.`,
      { link: p.link, label: 'Confirm this email address' },
      `The link works once and stops working in ${p.hours} hours. If you did not ask for this, you can ignore this email.`,
    ]),
  },
  reset_password: {
    params: z.object({ link, minutes: z.number().int().positive() }).strict(),
    render: (p) => message(`Reset your ${APP} password`, [
      `Someone asked to reset the password of the ${APP} account for this address.`,
      { link: p.link, label: 'Choose a new password' },
      `The link works once and stops working in ${p.minutes} minutes. If you did not ask for this, you can ignore this email: your password has not changed.`,
    ]),
  },
  password_changed: {
    params: z.object({ when: optionalShort }).strict(),
    render: (p) => message(`Your ${APP} password was changed`, [
      `The password of your ${APP} account was changed${when(p)}. You were signed out on your other devices.`,
      NOT_YOU,
    ]),
  },
  email_changed: {
    params: z.object({ newEmail: short, when: optionalShort }).strict(),
    render: (p) => message(`The email address of your ${APP} account was changed`, [
      `The email address of your ${APP} account was changed to ${p.newEmail}${when(p)}. Emails about the account now go there, and this address no longer signs in.`,
      NOT_YOU,
    ]),
  },
  invitation: {
    params: z.object({ link, orgName: short, inviterName: short, days: z.number().int().positive() }).strict(),
    render: (p) => message(`${p.inviterName} invited you to ${p.orgName} on ${APP}`, [
      `${p.inviterName} invited you to join ${p.orgName} on ${APP}.`,
      { link: p.link, label: 'Accept the invitation' },
      `The invitation stops working in ${p.days} days. If you were not expecting it, you can ignore this email.`,
    ]),
  },
  new_sign_in: {
    params: z.object({ link, device: short, ip: short, when: optionalShort }).strict(),
    render: (p) => message(`New sign-in to your ${APP} account`, [
      `Your ${APP} account was signed in from a new device${when(p)}: ${p.device}, from address ${p.ip}.`,
      { link: p.link, label: 'See your signed-in devices' },
      NOT_YOU,
    ]),
  },
  mfa_changed: {
    params: z.object({ change: short, when: optionalShort }).strict(),
    render: (p) => message(`Your ${APP} sign-in protection changed`, [
      `Two-step sign-in on your ${APP} account changed${when(p)}: ${p.change}.`,
      NOT_YOU,
    ]),
  },
  account_locked: {
    params: z.object({ when: optionalShort }).strict(),
    render: (p) => message(`Many failed sign-ins to your ${APP} account`, [
      `There have been 10 failed sign-ins in a row to your ${APP} account${when(p)}. Sign-in is paused for a few minutes after each new failure.`,
      'If this was you, wait a few minutes or reset your password. If it was not you, your password is still safe as long as nobody knows it; consider changing it.',
    ]),
  },
  support_access: {
    params: z.object({ orgName: short, staffName: short, reason: optionalShort, when: optionalShort }).strict(),
    render: (p) => message(`${APP} support entered ${p.orgName}`, [
      `${p.staffName} from ${APP} support started working in ${p.orgName}${when(p)}.${p.reason ? ` Reason given: ${p.reason}.` : ''}`,
      'You can see everything support did in the activity log.',
    ]),
  },
  approval_request: {
    params: z.object({ link, orgName: short, requester: short, action: short }).strict(),
    render: (p) => message(`Approval needed in ${p.orgName}`, [
      `${p.requester} asks for approval to ${p.action} in ${p.orgName}.`,
      { link: p.link, label: 'Review the request' },
    ]),
  },
  break_glass: {
    params: z.object({ staffName: short, reason: short, when: optionalShort }).strict(),
    render: (p) => message(`${APP} emergency access was used`, [
      `${p.staffName} used emergency access${when(p)}. Reason given: ${p.reason}.`,
      'Check the platform activity log.',
    ]),
  },
  // Org deletion (PLAT, platform/org-deletion.js): a 30-day grace, then everything is erased.
  org_deletion_scheduled: {
    params: z.object({ orgName: short, dueDate: short, reason: optionalShort }).strict(),
    render: (p) => message(`${p.orgName} will be deleted on ${p.dueDate}`, [
      `${p.orgName} has been scheduled for deletion on ${APP}. Its people can no longer use it.${p.reason ? ` Reason given: ${p.reason}.` : ''}`,
      `On ${p.dueDate} all of its data is erased for good, including its recorders, cameras, views and settings, and its encryption keys are destroyed. Until then ${APP} support can restore it.`,
    ]),
  },
  org_restored: {
    params: z.object({ orgName: short }).strict(),
    render: (p) => message(`${p.orgName} was restored`, [
      `${p.orgName} is no longer scheduled for deletion. Its people can use it again.`,
    ]),
  },
};

/** The template names. */
export const TEMPLATE_NAMES = Object.freeze(Object.keys(TEMPLATES));

/** Thrown for an unknown template or bad parameters. Never carries the parameters (they hold links). */
export class TemplateError extends Error {
  /** @param {string} message */
  constructor(message) { super(message); this.name = 'TemplateError'; }
}

/**
 * @param {string} template one of TEMPLATE_NAMES
 * @param {Record<string, unknown>} params
 * @returns {{ subject: string, text: string, html: string }}
 */
export function renderTemplate(template, params) {
  const t = Object.hasOwn(TEMPLATES, template) ? TEMPLATES[template] : null;
  if (!t) throw new TemplateError(`unknown email template "${String(template).slice(0, 40)}"`);
  const parsed = t.params.safeParse(params ?? {});
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(params)'))].join(', ');
    throw new TemplateError(`bad parameters for email template ${template}: ${fields}`);
  }
  return t.render(parsed.data);
}
