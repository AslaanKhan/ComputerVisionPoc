/** Password: change it with the current one. Other devices are signed out afterwards (spec §10.2). */
import { el } from '../dom.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { showIssues } from '../form-issues.js';
import {
  asyncForm, messageLine, newPasswordFields, passwordField, submitButton,
} from '../auth/form-kit.js';
import { accountBlock } from './block.js';

/** @param {{ me: object, authApi: { changePassword: (current: string, next: string) => Promise<unknown> } }} deps */
export function passwordBlock({ me, authApi }) {
  const message = messageLine();
  // Lets a password manager update the right account.
  const username = el('input', { className: 'visually-hidden', attrs: { type: 'email', autocomplete: 'username', tabindex: '-1', 'aria-hidden': 'true', readonly: '' } });
  username.value = me.user.email ?? '';
  const current = passwordField({ label: 'Current password', name: 'current-password', autocomplete: 'current-password' });
  const fresh = newPasswordFields({ email: me.user.email });
  // POST /api/me/password names the new password `next`: a refusal's issue goes under this field.
  fresh.password.setAttribute('data-field', 'next');
  const submit = submitButton('Change password', 'btn btn-primary btn-sm');
  const form = asyncForm({
    className: 'account-form',
    label: 'Change password',
    submit,
    busyText: 'Saving…',
    children: [username, current.node, ...fresh.nodes, message.node, el('div', { className: 'auth-actions' }, [submit])],
    onSubmit: async () => {
      if (!current.input.value) { message.error('Type your current password.'); current.input.focus(); return; }
      const problem = fresh.problem();
      if (problem) { message.error(problem); fresh.password.focus(); return; }
      try {
        await authApi.changePassword(current.input.value, fresh.password.value);
        form.querySelectorAll('input').forEach((input) => { if (input !== username) input.value = ''; });
        message.info('Password changed. You\'ve been signed out on your other devices.');
      } catch (err) {
        showIssues(form, err);
        message.error(err?.code === 'INVALID_CREDENTIALS' ? 'Your current password isn\'t right.' : authErrorMessage(err));
        current.input.focus();
      }
    },
  });
  return accountBlock({ title: 'Password', children: [form] });
}
