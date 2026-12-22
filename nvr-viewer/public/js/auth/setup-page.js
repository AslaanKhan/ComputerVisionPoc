/**
 * First run (spec §11.1): the one-time setup link makes the first super admin. They choose a
 * name and password, then must turn on two-step sign-in (TOTP; passkeys too once there is a
 * domain). The same 2FA step is used when an org requires 2FA from someone who has none yet.
 */
import { el } from '../dom.js';
import { authErrorMessage } from './auth-copy.js';
import { showIssues } from '../form-issues.js';
import {
  asyncForm, field, linkButton, messageLine, newPasswordFields, submitButton,
} from './form-kit.js';
import { totpSetup } from '../account/totp-setup.js';

/**
 * @typedef {import('./recovery-pages.js').PageDeps & { onDone: () => void }} SetupDeps
 *   onDone: signed in and set up: the app starts
 */

/**
 * The required 2FA step: no way around it but signing in again later.
 * @param {SetupDeps} deps @param {{ first?: boolean }} [opts] first: right after the setup link
 */
export function showMfaSetup(deps, { first = false } = {}) {
  const setup = totpSetup({ authApi: deps.authApi, onFinished: deps.onDone });
  deps.view.show({
    title: 'Turn on two-step sign-in',
    intro: first
      ? 'One more step. Your account needs a second step at sign-in: a code from an app on your phone.'
      : 'Your organisation asks everyone to use two-step sign-in. Set it up to continue.',
    body: [setup.node, first ? null : el('p', { className: 'auth-aside' }, [linkButton('Back to sign in', () => deps.go('#/sign-in'))])],
  });
  setup.start();
}

/** @param {SetupDeps} deps @param {string} token */
export function showSetup(deps, token) {
  if (!token) {
    deps.view.show({
      title: 'This setup link isn\'t complete',
      intro: 'Open the whole link printed by the setup command. It works once, for 30 minutes.',
      body: [],
    });
    return;
  }
  const message = messageLine();
  const name = field({ label: 'Your name', name: 'name', autocomplete: 'name', attrs: { required: '', maxlength: '100' } });
  const fields = newPasswordFields();
  const submit = submitButton('Continue');
  const form = asyncForm({
    label: 'Set up your account',
    submit,
    busyText: 'Saving…',
    children: [name.node, ...fields.nodes, message.node, submit],
    onSubmit: async () => {
      const displayName = String(name.input.value ?? '').trim();
      if (!displayName) { message.error('Type your name.'); name.input.focus(); return; }
      const problem = fields.problem();
      if (problem) { message.error(problem); fields.password.focus(); return; }
      try {
        await deps.authApi.setup(token, { password: fields.password.value, displayName });
        showMfaSetup(deps, { first: true });
      } catch (err) {
        showIssues(form, err);
        message.error(authErrorMessage(err, 'link'));
      }
    },
  });
  deps.view.show({
    title: 'Set up NVR Viewer',
    intro: 'You\'re making the first administrator account. Choose your name and a password.',
    body: [form],
    focus: name.input,
  });
}
