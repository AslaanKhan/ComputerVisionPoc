/**
 * The sign-in page: email and password (or a passkey, where available), then the 2FA step: a code
 * from the authenticator app, a recovery code, or a passkey. Each step is drawn into the auth view.
 */
import { el } from '../dom.js';
import { asyncForm, field, linkButton, messageLine, passwordField, submitButton } from './form-kit.js';

/**
 * @typedef {{ view: ReturnType<typeof import('./auth-view.js').mountAuthView>,
 *   flow: ReturnType<typeof import('./sign-in-flow.js').createSignInFlow>,
 *   passkeys: boolean, providers?: string[], go: (hash: string) => void,
 *   onDone: () => void, onMfaSetup: () => void }} SignInDeps
 *   passkeys: the server and this browser can both use passkeys
 *   providers: the Google / Microsoft sign-ins set up on this server (GET /api/auth/oidc)
 *   onDone: signed in; onMfaSetup: the org requires 2FA and this person has none yet
 */

/**
 * Moves on from a step's outcome ('password' outcomes are shown by the step itself).
 * @param {SignInDeps} deps @param {import('./sign-in-flow.js').Outcome} outcome
 */
function follow(deps, outcome) {
  if (outcome.step === 'done') deps.onDone();
  else if (outcome.step === 'mfa_setup') deps.onMfaSetup();
  else if (outcome.step === 'mfa') showSecondFactor(deps, outcome, secondStepKind(outcome.methods));
  else if (outcome.error) showPassword(deps, { error: outcome.error });
}

/** "Sign in with a passkey": hidden unless the server and this browser can use passkeys. */
function passkeyButton(deps, message) {
  const button = el('button', {
    className: 'btn auth-wide',
    text: 'Sign in with a passkey',
    attrs: { type: 'button' },
    on: {
      click: async () => {
        message.clear();
        const outcome = await deps.flow.passkey();
        if (outcome.error) message.error(outcome.error);
        else follow(deps, outcome);
      },
    },
  });
  button.hidden = !deps.passkeys;
  return button;
}

/** How each OIDC provider is named on its button. */
export const PROVIDER_NAMES = Object.freeze({ google: 'Google', microsoft: 'Microsoft' });

/**
 * "Sign in with Google" / "Microsoft": plain links to the server, which sends the browser on to the
 * provider and back. Only the providers the server lists, and only those this page knows.
 * @param {string[]} [providers]
 */
export function ssoButtons(providers = []) {
  return providers.filter((p) => PROVIDER_NAMES[p]).map((p) => el('a', {
    className: 'btn auth-wide', text: `Sign in with ${PROVIDER_NAMES[p]}`,
    attrs: { href: `api/auth/oidc/${encodeURIComponent(p)}/start?intent=sign-in` },
  }));
}

/**
 * The first step.
 * @param {SignInDeps} deps @param {{ error?: string, email?: string }} [opts]
 */
export function showPassword(deps, { error = '', email = '' } = {}) {
  const message = messageLine();
  const emailField = field({ label: 'Email', name: 'email', type: 'email', autocomplete: 'username', attrs: { inputmode: 'email', required: '', maxlength: '254' } });
  emailField.input.value = email;
  const passwordBox = passwordField({ label: 'Password', name: 'password', autocomplete: 'current-password' });
  const submit = submitButton('Sign in');
  const form = asyncForm({
    label: 'Sign in',
    submit,
    busyText: 'Signing in…',
    children: [emailField.node, passwordBox.node, message.node, submit],
    onSubmit: async () => {
      message.clear();
      const outcome = await deps.flow.password(emailField.input.value, passwordBox.input.value);
      if (outcome.error) {
        message.error(outcome.error);
        passwordBox.input.value = '';
        passwordBox.input.focus();
        return;
      }
      follow(deps, outcome);
    },
  });
  const passkey = passkeyButton(deps, message);
  const sso = ssoButtons(deps.providers);
  if (error) message.error(error);
  deps.view.show({
    title: 'Sign in',
    body: [
      form,
      deps.passkeys || sso.length ? el('div', { className: 'auth-or', attrs: { 'aria-hidden': 'true' } }, [el('span', { text: 'or' })]) : null,
      passkey,
      ...sso,
      el('p', { className: 'auth-aside' }, [linkButton('Forgot your password?', () => deps.go('#/forgot'))]),
    ],
    focus: email ? passwordBox.input : emailField.input,
  });
}

/** The 2FA step's input: the app's 6-digit code, or a recovery code. @param {'code'|'recovery'} kind */
function secondFactorField(kind) {
  if (kind === 'recovery') {
    return field({
      label: 'Recovery code', name: 'recovery-code', autocomplete: 'off',
      hint: 'One of the codes you saved when you set up two-step sign-in. Each works once.', attrs: { required: '', maxlength: '64' },
    });
  }
  return field({
    label: 'Code from your authenticator app', name: 'code', autocomplete: 'one-time-code',
    hint: 'Open the app on your phone and type the 6-digit code it shows for NVR Viewer.',
    attrs: { inputmode: 'numeric', pattern: '[0-9 ]*', maxlength: '7', required: '' },
  });
}

/** What the second step offers when the server did not say (an older answer). */
const DEFAULT_METHODS = Object.freeze(['totp', 'recovery']);

/**
 * The box the second step opens with: the app's code, unless the account has only recovery codes.
 * @param {string[]|undefined} methods @returns {'code'|'recovery'}
 */
export const secondStepKind = (methods) => (methods?.length && !methods.includes('totp') && methods.includes('recovery') ? 'recovery' : 'code');

/**
 * The 2FA step.
 * @param {SignInDeps} deps @param {{ methods?: string[], error?: string }} outcome @param {'code'|'recovery'} kind
 */
export function showSecondFactor(deps, outcome, kind) {
  const methods = outcome.methods?.length ? outcome.methods : DEFAULT_METHODS;
  const message = messageLine();
  const input = secondFactorField(kind);
  const submit = submitButton('Continue');
  const handle = (next) => {
    if (next.step === 'mfa') {
      message.error(next.error ?? '');
      input.input.value = '';
      input.input.focus();
      return;
    }
    follow(deps, next);
  };
  const form = asyncForm({
    label: 'Two-step sign-in',
    submit,
    busyText: 'Checking…',
    children: [input.node, message.node, submit],
    onSubmit: async () => {
      message.clear();
      handle(kind === 'recovery' ? await deps.flow.recovery(input.input.value) : await deps.flow.code(input.input.value));
    },
  });
  const passkeyChoice = deps.passkeys && methods.includes('passkey')
    ? el('button', {
      className: 'btn auth-wide', text: 'Use a passkey instead', attrs: { type: 'button' },
      on: { click: async () => { message.clear(); handle(await deps.flow.passkeyAsSecondFactor()); } },
    })
    : null;
  if (outcome.error) message.error(outcome.error);
  deps.view.show({
    title: 'Two-step sign-in',
    intro: kind === 'code' ? 'Your account has two-step sign-in on. Confirm it\'s you with your second step.' : 'Lost your phone? Use a recovery code.',
    body: [form, passkeyChoice, ...otherChoices(deps, methods, kind)],
    focus: input.input,
  });
}

/** Switch between the app's code and a recovery code; or start again. */
function otherChoices(deps, methods, kind) {
  const other = kind === 'code' ? 'recovery' : 'code';
  const switchText = kind === 'code' ? 'Use a recovery code instead' : 'Use the code from your app instead';
  const canSwitch = methods.includes(other === 'code' ? 'totp' : 'recovery');
  return [
    canSwitch ? el('p', { className: 'auth-aside' }, [linkButton(switchText, () => showSecondFactor(deps, { methods }, other))]) : null,
    el('p', { className: 'auth-aside' }, [linkButton('Back to sign in', () => showPassword(deps))]),
  ];
}
