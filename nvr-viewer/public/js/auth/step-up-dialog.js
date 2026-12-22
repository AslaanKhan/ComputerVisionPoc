/**
 * The re-auth dialog (spec §10.6, §13): a sensitive change answered 401 STEP_UP_REQUIRED, so the
 * person types their password (and code) again, or uses a passkey. api.js then sends the change
 * once more. Several requests asking at once share one dialog.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { focusBack, uniqueId } from '../dialog-helpers.js';
import { authApi as defaultAuthApi } from './auth-api.js';
import { authErrorMessage } from './auth-copy.js';
import { currentMe } from './session.js';
import { getPasskey as browserGetPasskey, passkeysOffered } from './webauthn-client.js';
import { field, messageLine, passwordField, setBusy } from './form-kit.js';

let open = null;

/**
 * @typedef {{ authApi?: { stepUp: (body: object) => Promise<unknown>, passkeyOptions: () => Promise<object>,
 *   methods: () => Promise<{ passkeys?: boolean }> }, me?: object|null, passkeys?: boolean,
 *   getPasskey?: (options: object) => Promise<object> }} StepUpDeps
 *   me: the /api/me document (decides whether to ask for a code); passkeys: offer a passkey
 */

/** Whether to ask for the app's code: yes unless the account is known to have no TOTP. */
const wantsCode = (me) => me?.user?.mfa?.totp !== false;

/** The dialog's inputs: the password, the app's code where the account may have one, and the hidden username. */
function stepUpFields(me) {
  const password = passwordField({ label: 'Password', name: 'password', autocomplete: 'current-password' });
  const code = wantsCode(me)
    ? field({
      label: 'Code from your authenticator app', name: 'code', autocomplete: 'one-time-code',
      hint: me?.user?.mfa?.totp ? undefined : 'If you use two-step sign-in.', attrs: { inputmode: 'numeric', pattern: '[0-9 ]*', maxlength: '7' },
    })
    : null;
  // Lets a password manager fill the right account.
  const username = el('input', { className: 'visually-hidden', attrs: { type: 'email', autocomplete: 'username', tabindex: '-1', 'aria-hidden': 'true', readonly: '' } });
  username.value = me?.user?.email ?? '';
  return { password, code, username };
}

/** The dialog's form around the fields. */
function stepUpForm({ titleId, fields, message, passkey, confirm, close }) {
  return el('form', { className: 'dialog-body', attrs: { novalidate: '' } }, [
    el('div', { className: 'dialog-head' }, [
      el('h2', { text: 'Confirm it\'s you', attrs: { id: titleId } }),
      el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close' }, on: { click: close } }, [icon('x')]),
    ]),
    el('p', { className: 'confirm-text', text: 'For your security, type your password again before making this change.' }),
    fields.username, fields.password.node, fields.code?.node ?? null, message.node, passkey,
    el('div', { className: 'dialog-actions' }, [
      el('button', { className: 'btn btn-quiet', text: 'Cancel', attrs: { type: 'button' }, on: { click: close } }),
      confirm,
    ]),
  ]);
}

/** What a refused passkey is told (not "password or code": none was typed). */
const PASSKEY_REFUSED = 'That passkey didn\'t work. Try it again, or type your password.';

/** Sends a step-up; on a wrong answer, says so and starts the fields again. @returns {Promise<boolean>} */
async function sendStepUp({ authApi, body, fields, message, confirm }) {
  setBusy(confirm, true, 'Checking…');
  message.clear();
  try {
    await authApi.stepUp(body);
    return true;
  } catch (err) {
    const wrong = err?.code === 'INVALID_CREDENTIALS' || err?.code === 'INVALID_CODE';
    // A passkey that did not verify is refused the same way (INVALID_CREDENTIALS): say what was tried.
    const tried = 'webauthn' in body ? PASSKEY_REFUSED : 'That password or code isn\'t right. Try again.';
    message.error(wrong ? tried : authErrorMessage(err, 'code'));
    fields.password.input.value = '';
    if (fields.code) fields.code.input.value = '';
    fields.password.input.focus();
    return false;
  } finally {
    setBusy(confirm, false);
  }
}

/** @param {StepUpDeps} deps @returns {Promise<boolean>} */
function showDialog({ authApi, me, passkeys, getPasskey }) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const titleId = uniqueId('step-up-title');
    const message = messageLine();
    const fields = stepUpFields(me);
    const confirm = el('button', { className: 'btn btn-primary', text: 'Confirm', attrs: { type: 'submit' } });
    const dialog = el('dialog', { className: 'confirm-dialog step-up-dialog', attrs: { 'aria-labelledby': titleId } });
    let confirmed = false;
    const send = async (body) => {
      confirmed = await sendStepUp({ authApi, body, fields, message, confirm });
      if (confirmed) dialog.close('ok');
    };
    const usePasskey = async () => {
      try { await send({ webauthn: await getPasskey(await authApi.passkeyOptions()) }); } catch { message.error(authErrorMessage({ code: 'PASSKEY_FAILED' })); }
    };
    const passkey = passkeys ? el('button', { className: 'btn', text: 'Use a passkey', attrs: { type: 'button' }, on: { click: usePasskey } }) : null;
    const form = stepUpForm({ titleId, fields, message, passkey, confirm, close: () => dialog.close('') });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (confirm.disabled) return;
      if (!fields.password.input.value) { message.error('Type your password.'); fields.password.input.focus(); return; }
      const digits = String(fields.code?.input.value ?? '').replace(/\s+/g, '');
      send({ password: fields.password.input.value, ...(digits ? { code: digits } : {}) });
    });
    dialog.append(form);
    dialog.addEventListener('close', () => { dialog.remove(); focusBack(opener); resolve(confirmed); });
    document.body.append(dialog);
    dialog.showModal();
    fields.password.input.focus();
  });
}

/**
 * Asks once; concurrent callers share the same answer.
 * @param {unknown} [_err] the STEP_UP_REQUIRED error (unused today) @param {StepUpDeps} [deps]
 * @returns {Promise<boolean>} true when the server accepted the step-up
 */
export function askStepUp(_err, deps = {}) {
  if (open) return open;
  const authApi = deps.authApi ?? defaultAuthApi;
  open = (async () => {
    const me = deps.me ?? currentMe();
    const hasPasskey = (me?.user?.mfa?.passkeys ?? 1) > 0; // unknown: offer it, the browser will say
    const passkeys = hasPasskey && (deps.passkeys ?? await passkeysOffered(authApi));
    return showDialog({ authApi, me, passkeys, getPasskey: deps.getPasskey ?? browserGetPasskey });
  })().finally(() => { open = null; });
  return open;
}
