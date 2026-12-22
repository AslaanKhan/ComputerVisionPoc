/**
 * An invitation to join an organisation (#/invite?token=…, spec §12.9). It shows the organisation
 * and who invited whom, then:
 * - signed in with the invited email: "Join";
 * - signed in as someone else: says so, with "Sign out" (the link opens again afterwards);
 * - signed out, the email has an account: "Sign in to join" (sign-in comes back here);
 * - signed out, no account yet: "Create your account" (name and password), then two-step sign-in
 *   when the organisation requires it.
 */
import { el } from '../dom.js';
import { LINK_PROBLEM, authErrorMessage } from './auth-copy.js';
import { showIssues } from '../form-issues.js';
import { signInHash } from './auth-routes.js';
import {
  asyncForm, field, messageLine, newPasswordFields, submitButton,
} from './form-kit.js';
import { askForLink, backToSignIn } from './recovery-pages.js';
import { showMfaSetup } from './setup-page.js';

/**
 * @typedef {import('./recovery-pages.js').PageDeps & { signedIn: boolean, me?: object|null,
 *   onDone: () => void }} InviteDeps
 *   onDone: joined (and signed in): the app starts on the new organisation
 */

const sameEmail = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/** "Ravi Mehta invited you to join Acme as Viewer." @param {object} inv */
export function invitationIntro(inv) {
  const who = inv.invitedBy?.name ? `${inv.invitedBy.name} invited you` : 'You\'re invited';
  return `${who} to join ${inv.org?.name ?? 'an organisation'}${inv.role?.name ? ` as ${inv.role.name}` : ''}.`;
}

/**
 * What to show, given the invitation and who is here. Pure, for tests.
 * @returns {'join'|'wrong-account'|'sign-in'|'create'}
 */
export function inviteStep(inv, { signedIn, me }) {
  if (signedIn) return sameEmail(me?.user?.email, inv.email) ? 'join' : 'wrong-account';
  return inv.accountExists ? 'sign-in' : 'create';
}

/** After accepting: two-step sign-in first when the organisation requires it. */
function afterAccept(deps, answer) {
  if (answer?.next === 'mfa_setup') showMfaSetup({ ...deps, onDone: deps.onDone });
  else deps.onDone();
}

function joinForm(deps, token, inv) {
  const message = messageLine();
  const submit = submitButton(`Join ${inv.org?.name ?? ''}`.trim());
  return asyncForm({
    label: 'Join the organisation', submit, busyText: 'Joining…', children: [message.node, submit],
    onSubmit: async () => {
      try {
        afterAccept(deps, await deps.authApi.acceptInvitation(token, {}));
      } catch (err) {
        message.error(authErrorMessage(err, 'link'));
      }
    },
  });
}

function createForm(deps, token, inv) {
  const message = messageLine();
  const email = field({ label: 'Email', name: 'email', type: 'email', autocomplete: 'username', attrs: { readonly: '' } });
  email.input.value = inv.email ?? '';
  const name = field({ label: 'Your name', name: 'name', autocomplete: 'name', attrs: { required: '', maxlength: '100' } });
  const fields = newPasswordFields({ email: inv.email ?? '' });
  const submit = submitButton('Create account and join');
  const form = asyncForm({
    label: 'Create your account', submit, busyText: 'Creating…',
    children: [email.node, name.node, ...fields.nodes, message.node, submit],
    onSubmit: async () => {
      const displayName = String(name.input.value ?? '').trim();
      if (!displayName) { message.error('Type your name.'); name.input.focus(); return; }
      const problem = fields.problem();
      if (problem) { message.error(problem); fields.password.focus(); return; }
      try {
        afterAccept(deps, await deps.authApi.acceptInvitation(token, { displayName, password: fields.password.value }));
      } catch (err) {
        showIssues(form, err);
        message.error(err?.code === 'ACCOUNT_EXISTS' ? 'There\'s already an account with this email. Sign in to join.' : authErrorMessage(err, 'link'));
      }
    },
  });
  return { form, focus: name.input };
}

function wrongAccount(deps, token, inv) {
  const signOut = el('button', {
    className: 'btn btn-primary', text: 'Sign out', attrs: { type: 'button' },
    on: {
      click: async () => {
        try { await deps.authApi.signOut(); } catch { /* signed out already, or the server will say on the next page */ }
        history.replaceState(history.state, '', `#/invite?token=${encodeURIComponent(token)}`);
        location.reload();
      },
    },
  });
  deps.view.show({
    title: `Join ${inv.org?.name ?? 'the organisation'}`,
    intro: `This invitation is for ${inv.email}, but you're signed in as ${deps.me?.user?.email ?? 'someone else'}. Sign out, then sign in or create an account with ${inv.email}.`,
    body: [el('div', { className: 'auth-actions' }, [signOut])],
  });
}

/** @param {InviteDeps} deps @param {string} token */
export async function showInvite(deps, token) {
  if (!token) { askForLink(deps, 'invite'); return; }
  deps.view.show({ title: 'Checking your invitation', body: [el('p', { className: 'muted', text: 'One moment…' })] });
  let inv;
  try {
    inv = await deps.authApi.invitation(token);
  } catch (err) {
    const gone = ['TOKEN_INVALID', 'TOKEN_EXPIRED'].includes(err?.code) || [400, 404, 410].includes(err?.status);
    deps.view.show({
      title: 'This invitation can\'t be used',
      intro: gone ? `${LINK_PROBLEM.replace('Ask for a new one.', 'Ask the person who invited you for a new one.')}` : authErrorMessage(err),
      body: [backToSignIn(deps)],
    });
    return;
  }
  const step = inviteStep(inv, deps);
  const title = `Join ${inv.org?.name ?? 'the organisation'}`;
  if (step === 'wrong-account') { wrongAccount(deps, token, inv); return; }
  if (step === 'join') {
    deps.view.show({ title, intro: invitationIntro(inv), body: [joinForm(deps, token, inv)] });
    return;
  }
  if (step === 'sign-in') {
    const go = el('button', {
      className: 'btn btn-primary auth-submit', text: 'Sign in to join', attrs: { type: 'button' },
      on: { click: () => deps.go(signInHash(`#/invite?token=${encodeURIComponent(token)}`)) },
    });
    deps.view.show({ title, intro: `${invitationIntro(inv)} You already have an account with ${inv.email}.`, body: [go] });
    return;
  }
  const { form, focus } = createForm(deps, token, inv);
  deps.view.show({ title, intro: `${invitationIntro(inv)} Create your account to accept.`, body: [form, backToSignIn(deps)], focus });
}
