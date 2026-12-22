/**
 * Settings › This browser: "Low-delay live video". Kept per browser (live-webrtc.js); the live
 * wall picks it up the next time it draws its tiles. Usable only when the server offers it.
 */
import { el } from './dom.js';
import { api } from './api.js';
import { isLowDelayWanted, setLowDelayWanted } from './live-webrtc.js';

const ID = 'settings-low-delay-switch';
const HELP_ON = 'Live tiles show the picture sooner after it happens (under half a second instead of 1 to 3 seconds), '
  + 'where the camera\'s video format and this browser allow it. Each tile says which delay it has.';
const HELP_OFF = 'Not available on this server yet. Ask your installer to turn it on.';

/** The words under the switch. @param {boolean} available @returns {string} */
export const lowDelayHelp = (available) => (available ? HELP_ON : HELP_OFF);

/** @returns {HTMLElement} the settings row */
export function lowDelaySwitch() {
  const help = el('p', { className: 'muted', attrs: { id: `${ID}-help` }, text: lowDelayHelp(false) });
  const input = el('input', {
    className: 'diag-switch-input',
    attrs: { type: 'checkbox', role: 'switch', id: ID, 'aria-describedby': `${ID}-help`, disabled: '' },
    on: { change: (e) => setLowDelayWanted(e.target.checked) },
  });
  input.checked = isLowDelayWanted();
  api.status().then(({ media }) => {
    const available = Boolean(media?.lowLatency);
    input.disabled = !available;
    help.textContent = lowDelayHelp(available);
  }).catch(() => { /* the server did not answer: stays unavailable */ });
  return el('div', { className: 'settings-row' }, [
    el('label', { className: 'diag-switch', attrs: { for: ID } }, [
      input,
      el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }),
      el('span', { className: 'diag-switch-label', text: 'Low-delay live video' }),
    ]),
    help,
  ]);
}
