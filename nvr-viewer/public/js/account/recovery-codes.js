/**
 * Recovery codes, shown once: copy them, download them as a text file, and say they are saved
 * before going on. Used after TOTP setup and when making a new set on the account page.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { recoveryCodesText } from './account-model.js';

/** Downloads text as a file, entirely in the browser. */
function downloadText(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = el('a', { attrs: { href: url, download: name } });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * @param {{ codes: string[], email?: string, doneText?: string, onDone: () => void }} opts
 * @returns {HTMLElement}
 */
export function recoveryCodesView({ codes, email = '', doneText = 'Continue', onDone }) {
  const message = messageLine();
  const text = recoveryCodesText(codes, email);
  const checkId = uniqueId('recovery-saved');
  const saved = el('input', { attrs: { type: 'checkbox', id: checkId } });
  const done = el('button', { className: 'btn btn-primary', text: doneText, attrs: { type: 'button' }, on: { click: () => onDone() } });
  done.disabled = true;
  saved.addEventListener('change', () => { done.disabled = !saved.checked; });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      message.info('Copied. Paste them somewhere safe, like a password manager.');
    } catch {
      message.error('This browser didn\'t allow copying. Download them instead, or write them down.');
    }
  };
  return el('div', { className: 'recovery-codes' }, [
    el('p', { className: 'recovery-codes-lead', text: 'Save these recovery codes. If you lose your phone, each one lets you sign in once. They won\'t be shown again.' }),
    el('ol', { className: 'recovery-codes-list mono', attrs: { 'aria-label': 'Recovery codes' } }, codes.map((code) => el('li', { text: code }))),
    el('div', { className: 'recovery-codes-actions' }, [
      el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: { click: copy } }, [icon('copy', { size: 14 }), el('span', { text: 'Copy' })]),
      el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: { click: () => downloadText('nvr-viewer-recovery-codes.txt', text) } }, [icon('download-simple', { size: 14 }), el('span', { text: 'Download' })]),
    ]),
    message.node,
    el('label', { className: 'check', attrs: { for: checkId } }, [saved, el('span', { text: 'I\'ve saved these codes somewhere safe' })]),
    el('div', { className: 'auth-actions' }, [done]),
  ]);
}
