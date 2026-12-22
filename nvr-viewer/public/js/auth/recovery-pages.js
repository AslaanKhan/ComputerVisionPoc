/**
 * Forgot password, reset password (from an emailed link, or a link the admin copied by hand), and
 * the email check. None of them says whether an email has an account.
 */
import { el } from '../dom.js';
import { FORGOT_SENT, authErrorMessage } from './auth-copy.js';
import { showIssues } from '../form-issues.js';
import { tokenFromPaste } from './auth-routes.js';
import {
  asyncForm, field, linkButton, messageLine, newPasswordFields, submitButton,
} from './form-kit.js';

/**
 * @typedef {{ view: ReturnType<typeof import('./auth-view.js').mountAuthView>,
 *   authApi: ReturnType<typeof import('./auth-api.js').createAuthApi>, go: (hash: string) => void }} PageDeps
 */

export const backToSignIn = (deps) => el('p', { className: 'auth-aside' }, [linkButton('Back to sign in', () => deps.go('#/sign-in'))]);

/** @param {PageDeps} deps */
export function showForgot(deps) {
  const message = messageLine();
  const email = field({ label: 'Email', name: 'email', type: 'email', autocomplete: 'username', attrs: { inputmode: 'email', required: '', maxlength: '254' } });
  const submit = submitButton('Send reset link');
  const form = asyncForm({
    label: 'Reset your password',
    submit,
    busyText: 'Sending…',
    children: [email.node, message.node, submit],
    onSubmit: async () => {
      const value = String(email.input.value ?? '').trim();
      if (!value.includes('@')) { message.error('Type the email you sign in with.'); email.input.focus(); return; }
      try {
        await deps.authApi.forgot(value);
        deps.view.show({ title: 'Check your email', intro: FORGOT_SENT, body: [backToSignIn(deps)] });
      } catch (err) {
        message.error(authErrorMessage(err)); // only "can't reach the server" and the like: the answer never depends on the email
      }
    },
  });
  deps.view.show({
    title: 'Reset your password',
    intro: 'Type the email you sign in with. We\'ll send a link to choose a new password.',
    body: [form, backToSignIn(deps)],
    focus: email.input,
  });
}

/** A token pasted by hand when the link arrived broken. @param {PageDeps} deps */
export function askForLink(deps, page) {
  const message = messageLine();
  const link = field({ label: 'Link from your email or your admin', name: 'link', autocomplete: 'off', attrs: { required: '' } });
  const submit = submitButton('Continue');
  const form = asyncForm({
    label: 'Paste your link',
    submit,
    children: [link.node, message.node, submit],
    onSubmit: async () => {
      const token = tokenFromPaste(link.input.value);
      if (!token) { message.error('That doesn\'t look like a whole link. Copy all of it and paste it again.'); return; }
      deps.go(`#/${page}?token=${encodeURIComponent(token)}`);
    },
  });
  deps.view.show({ title: 'Paste your link', intro: 'This page needs the whole link you were sent. Paste it here.', body: [form, backToSignIn(deps)], focus: link.input });
}

/** @param {PageDeps} deps @param {string} token */
export function showReset(deps, token) {
  if (!token) { askForLink(deps, 'reset'); return; }
  const message = messageLine();
  const fields = newPasswordFields();
  const submit = submitButton('Set new password');
  const form = asyncForm({
    label: 'Choose a new password',
    submit,
    busyText: 'Saving…',
    children: [...fields.nodes, message.node, submit],
    onSubmit: async () => {
      const problem = fields.problem();
      if (problem) { message.error(problem); fields.password.focus(); return; }
      try {
        await deps.authApi.reset(token, fields.password.value);
        deps.view.show({
          title: 'Password changed',
          intro: 'Your new password is set, and you\'ve been signed out everywhere else. Sign in with it now.',
          body: [el('div', { className: 'auth-actions' }, [el('button', { className: 'btn btn-primary', text: 'Sign in', attrs: { type: 'button' }, on: { click: () => deps.go('#/sign-in') } })])],
        });
      } catch (err) {
        showIssues(form, err);
        message.error(authErrorMessage(err, 'link'));
      }
    },
  });
  deps.view.show({ title: 'Choose a new password', body: [form, backToSignIn(deps)], focus: fields.password });
}

/** @param {PageDeps & { signedIn: boolean, onContinue: () => void }} deps @param {string} token */
export async function showVerifyEmail(deps, token) {
  if (!token) { askForLink(deps, 'verify-email'); return; }
  deps.view.show({ title: 'Checking your email', body: [el('p', { className: 'muted', text: 'One moment…' })] });
  const next = el('button', {
    className: 'btn btn-primary', text: deps.signedIn ? 'Continue' : 'Sign in', attrs: { type: 'button' },
    on: { click: () => (deps.signedIn ? deps.onContinue() : deps.go('#/sign-in')) },
  });
  try {
    await deps.authApi.verifyEmail(token);
    deps.view.show({ title: 'Email confirmed', intro: 'Thanks. Your email address is confirmed.', body: [el('div', { className: 'auth-actions' }, [next])] });
  } catch (err) {
    deps.view.show({ title: 'This link didn\'t work', intro: authErrorMessage(err, 'link'), body: [el('div', { className: 'auth-actions' }, [next])] });
  }
}
