/**
 * Saving a switch whose change moves others (spec §6.5). The dialog already lists the cascade the
 * browser foresees; the save goes without `confirm`, and the server answers 409 CONFIRMATION_REQUIRED
 * with every change it would make. When that is exactly what was shown, the save is confirmed at once.
 * When it lists more (a repair: a switch that is on without something it needs is turned off, or a
 * cascade the browser did not foresee), those are shown first, and only a yes sends `confirm: true`.
 */
import { confirmDialog } from '../ui-kit.js';
import { nameOf } from './feature-effects.js';

/**
 * The changes the person has not been shown. Pure, for tests.
 * @param {{ key: string, on: boolean, reason?: string }[]} changes @param {string[]} shown keys listed in the dialog
 */
export function unseenChanges(changes, shown) {
  return changes.filter((c) => c.reason === 'repair' || !shown.includes(c.key));
}

/**
 * One plain sentence per change. Pure, for tests.
 * @param {Map<string, object>} byKey @param {{ key: string, on: boolean, reason?: string, cause?: string }[]} changes
 */
export function changeLines(byKey, changes) {
  return changes.map((c) => {
    const name = nameOf(byKey, c.key);
    const cause = c.cause ? nameOf(byKey, c.cause) : '';
    if (c.reason === 'repair') return `${name} turns off: it is on without ${cause}, which it needs.`;
    if (c.on) return `${name} turns on${cause ? `, because ${cause} needs it` : ''}.`;
    return `${name} turns off${cause ? `, because it needs ${cause}` : ''}.`;
  });
}

/**
 * @param {{ send: (confirm: boolean) => Promise<any>, shown: string[], byKey: Map<string, object>,
 *   ask?: typeof confirmDialog }} input  send(false) first; send(true) once the changes are seen
 * @returns {Promise<any>} the server's answer
 */
export async function saveWithConfirm({ send, shown, byKey, ask = confirmDialog }) {
  try {
    return await send(false);
  } catch (err) {
    const changes = err?.code === 'CONFIRMATION_REQUIRED' ? err.details?.changes : null;
    if (!Array.isArray(changes)) throw err;
    const extra = unseenChanges(changes, shown);
    if (!extra.length) return send(true);
    const yes = await ask({
      title: 'More switches change with this one',
      text: [...changeLines(byKey, changes), 'Save all of these?'].join(' '),
      confirmLabel: 'Save all',
    });
    if (!yes) throw new Error('Nothing was changed.');
    return send(true);
  }
}
