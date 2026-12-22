/**
 * Profile: the name others see, the time zone, and the email address (changing it sends a link to
 * the new address, and needs the password again).
 */
import { el } from '../dom.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { asyncForm, field, messageLine, submitButton } from '../auth/form-kit.js';
import { showIssues } from '../form-issues.js';
import { accountBlock, factLine } from './block.js';
import { browserTimeZone, timeZoneField } from '../time-zone-field.js';

/** @param {{ me: object, authApi: object, onChanged: () => void }} deps */
function profileForm({ me, authApi, onChanged }) {
  const message = messageLine();
  const name = field({ label: 'Your name', name: 'name', autocomplete: 'name', attrs: { maxlength: '100', required: '' } });
  name.input.value = me.user.displayName ?? '';
  const zone = timeZoneField(me.user.timezone ?? browserTimeZone(), 'account-timezone');
  if (!zone.input.value) zone.input.value = me.user.timezone ?? '';
  const submit = submitButton('Save', 'btn btn-primary btn-sm');
  const form = asyncForm({
    className: 'account-form',
    label: 'Profile',
    submit,
    busyText: 'Saving…',
    children: [name.node, zone.node, message.node, el('div', { className: 'auth-actions' }, [submit])],
    onSubmit: async () => {
      const displayName = String(name.input.value ?? '').trim();
      if (!displayName) { message.error('Type your name.'); name.input.focus(); return; }
      try {
        await authApi.updateMe({ displayName, timezone: zone.input.value || undefined });
        message.info('Saved.');
        onChanged();
      } catch (err) {
        showIssues(form, err);
        message.error(authErrorMessage(err));
      }
    },
  });
  return form;
}

/** @param {{ me: object, authApi: object }} deps */
function emailForm({ me, authApi }) {
  const message = messageLine();
  const email = field({ label: 'New email address', name: 'new-email', type: 'email', autocomplete: 'email', attrs: { maxlength: '254', required: '' } });
  const submit = submitButton('Send confirmation link', 'btn btn-sm');
  const form = asyncForm({
    className: 'account-form',
    label: 'Change email',
    submit,
    busyText: 'Sending…',
    children: [email.node, message.node, el('div', { className: 'auth-actions' }, [submit])],
    onSubmit: async () => {
      const value = String(email.input.value ?? '').trim();
      if (!value.includes('@')) { message.error('Type the new email address.'); email.input.focus(); return; }
      if (value.toLowerCase() === String(me.user.email).toLowerCase()) { message.error('That\'s already your email.'); return; }
      try {
        await authApi.changeEmail(value);
        message.info(`We've sent a link to ${value}. Your email changes when you open it.`);
        email.input.value = '';
      } catch (err) {
        showIssues(form, err);
        message.error(authErrorMessage(err));
      }
    },
  });
  form.hidden = true;
  const toggle = el('button', {
    className: 'btn btn-quiet btn-sm', text: 'Change email', attrs: { type: 'button', 'aria-expanded': 'false' },
    on: {
      click: () => {
        form.hidden = !form.hidden;
        toggle.setAttribute('aria-expanded', String(!form.hidden));
        if (!form.hidden) email.input.focus();
      },
    },
  });
  return el('div', { className: 'account-email' }, [el('div', { className: 'account-row' }, [factLine('Email', me.user.email), toggle]), form]);
}

/** @param {{ me: object, authApi: object, onChanged: () => void }} deps */
export function profileBlock(deps) {
  return accountBlock({ title: 'Profile', children: [profileForm(deps), emailForm(deps)] });
}
