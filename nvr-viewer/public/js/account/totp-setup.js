/**
 * Turning on two-step sign-in with an authenticator app (spec §10.4): the server makes a secret,
 * this page draws its QR code locally (qr-draw.js, no outside service), the person types the
 * first code to prove it works, then saves the recovery codes. Used by the account page, the
 * first-run setup page and sign-in when an org requires 2FA.
 */
import { el } from '../dom.js';
import { qrSvg } from '../qr-draw.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { asyncForm, field, messageLine, submitButton } from '../auth/form-kit.js';
import { formatSecret } from './account-model.js';
import { recoveryCodesView } from './recovery-codes.js';

/**
 * @param {{ authApi: { totpStart: () => Promise<{ uri: string, secret: string }>,
 *   totpConfirm: (code: string) => Promise<{ recoveryCodes: string[] }> },
 *   email?: string, onFinished: () => void, onCancel?: () => void }} opts
 *   onCancel: shown as a Cancel button where leaving is allowed (not when 2FA is required)
 * @returns {{ node: HTMLElement, start: () => Promise<void> }}
 */
export function totpSetup({ authApi, email = '', onFinished, onCancel }) {
  const node = el('div', { className: 'totp-setup', attrs: { 'aria-live': 'polite' } });
  const cancel = onCancel ? el('button', { className: 'btn btn-quiet', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => onCancel() } }) : null;

  function showCodes(codes) {
    node.replaceChildren(recoveryCodesView({ codes, email, doneText: 'Done', onDone: onFinished }));
  }

  function showScan({ uri, secret }) {
    const message = messageLine();
    const code = field({
      label: 'Code from the app', name: 'totp-code', autocomplete: 'one-time-code',
      hint: 'Type the 6-digit code the app shows now.', attrs: { inputmode: 'numeric', pattern: '[0-9 ]*', maxlength: '7', required: '' },
    });
    const submit = submitButton('Turn on', 'btn btn-primary');
    let picture;
    try {
      picture = qrSvg(uri, { label: 'QR code to scan with your authenticator app' });
    } catch {
      picture = el('p', { className: 'muted', text: 'The QR code couldn\'t be drawn. Type the key below into the app instead.' });
    }
    const form = asyncForm({
      label: 'Confirm the authenticator app',
      submit,
      busyText: 'Checking…',
      children: [code.node, message.node, el('div', { className: 'auth-actions' }, [cancel, submit])],
      onSubmit: async () => {
        const digits = String(code.input.value ?? '').replace(/\s+/g, '');
        if (!/^\d{6}$/.test(digits)) { message.error('Type the 6-digit code from the app.'); code.input.focus(); return; }
        try {
          const answer = await authApi.totpConfirm(digits);
          showCodes(answer?.recoveryCodes ?? []);
        } catch (err) {
          message.error(authErrorMessage(err, 'code'));
          code.input.value = '';
          code.input.focus();
        }
      },
    });
    node.replaceChildren(
      el('ol', { className: 'totp-steps' }, [
        el('li', { text: 'Install an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or 1Password.' }),
        el('li', { text: 'In the app, add an account and scan this QR code.' }),
      ]),
      el('div', { className: 'totp-qr' }, [picture]),
      el('p', { className: 'totp-secret-lead', text: 'Can\'t scan it? Type this key into the app instead:' }),
      el('p', { className: 'totp-secret mono', text: formatSecret(secret), attrs: { 'aria-label': `Key: ${formatSecret(secret).split('').join(' ')}` } }),
      form,
    );
    code.input.focus();
  }

  async function start() {
    node.replaceChildren(el('p', { className: 'muted', text: 'Getting a new key…' }));
    try {
      showScan(await authApi.totpStart());
    } catch (err) {
      const retry = el('button', { className: 'btn', text: 'Try again', attrs: { type: 'button' }, on: { click: () => start() } });
      node.replaceChildren(el('p', { className: 'auth-message error', text: authErrorMessage(err) }), el('div', { className: 'auth-actions' }, [cancel, retry]));
    }
  }

  return { node, start };
}
