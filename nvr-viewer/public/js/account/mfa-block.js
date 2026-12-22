/**
 * Two-step sign-in: set up the authenticator app (QR code drawn here), make a new set of recovery
 * codes, or turn it off. Changes here need the password again (api.js shows the re-auth dialog).
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog } from '../ui-kit.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { messageLine } from '../auth/form-kit.js';
import { accountBlock, factLine } from './block.js';
import { recoveryCodesView } from './recovery-codes.js';
import { totpSetup } from './totp-setup.js';

/**
 * @param {{ me: object, authApi: object, onChanged: () => void, confirm?: typeof confirmDialog }} deps
 *   confirm: asks before removing anything (tests pass their own)
 */
export function mfaBlock({ me, authApi, onChanged, confirm = confirmDialog }) {
  const isOn = Boolean(me.user.mfa?.totp);
  const message = messageLine();
  const area = el('div', { className: 'account-mfa-area' });
  const actions = el('div', { className: 'account-actions' });

  const startSetup = () => {
    const setup = totpSetup({
      authApi, email: me.user.email,
      onFinished: () => onChanged(),
      onCancel: () => { area.replaceChildren(); actions.hidden = false; },
    });
    actions.hidden = true;
    area.replaceChildren(setup.node);
    setup.start();
  };
  const newCodes = async () => {
    const yes = await confirm({ title: 'Make new recovery codes?', text: 'Your old recovery codes stop working. Save the new ones somewhere safe.', confirmLabel: 'Make new codes' });
    if (!yes) return;
    try {
      const { recoveryCodes } = await authApi.newRecoveryCodes();
      actions.hidden = true;
      area.replaceChildren(recoveryCodesView({ codes: recoveryCodes, email: me.user.email, doneText: 'Done', onDone: () => { area.replaceChildren(); actions.hidden = false; } }));
    } catch (err) {
      message.error(authErrorMessage(err));
    }
  };
  const turnOff = async () => {
    const yes = await confirm({ title: 'Turn off two-step sign-in?', text: 'Signing in will only need your password. Your recovery codes stop working.', confirmLabel: 'Turn off', danger: true });
    if (!yes) return;
    try {
      await authApi.totpRemove();
      onChanged();
    } catch (err) {
      message.error(authErrorMessage(err));
    }
  };

  const button = (text, iconName, onClick, className = 'btn btn-sm') => el('button', { className, attrs: { type: 'button' }, on: { click: onClick } }, [icon(iconName, { size: 14 }), el('span', { text })]);
  actions.append(...(isOn
    ? [button('New recovery codes', 'key', newCodes), button('Turn off', 'x', turnOff, 'btn btn-quiet btn-sm')]
    : [button('Set up', 'shield-check', startSetup, 'btn btn-primary btn-sm')]));

  return accountBlock({
    title: 'Two-step sign-in',
    lead: 'A code from an app on your phone, as well as your password. Someone who learns your password still can\'t get in.',
    children: [
      factLine('Authenticator app', el('strong', { className: isOn ? 'account-on' : 'account-off', text: isOn ? 'On' : 'Off' })),
      actions, message.node, area,
    ],
  });
}
