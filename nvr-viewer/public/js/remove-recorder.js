// Removing a recorder, which the server refuses while something of ours is still set on the recorder itself.
import { api } from './api.js';
import { confirmDialog } from './ui-kit.js';

/** What stays changed on the recorder when it is removed anyway, by the server's reason. */
const LEFT_BEHIND = Object.freeze({
  ALERTS_CHANGED: 'Removing it now leaves "Notify surveillance center" switched on for the chosen events on the recorder.',
  STILL_CONNECTED: 'Removing it now deletes the settings from before: you would have to set the connection on the recorder yourself.',
});

/** Removes it, asking first when something would stay changed. @param {{ id: string, name: string }} nvr */
export async function removeOrAsk(nvr) {
  try {
    await api.removeNvr(nvr.id);
  } catch (err) {
    if (!LEFT_BEHIND[err.code]) throw err;
    const isSure = await confirmDialog({
      title: `Remove ${nvr.name} anyway?`, text: `${err.message} ${LEFT_BEHIND[err.code]}`, confirmLabel: 'Remove anyway', danger: true,
    });
    if (!isSure) throw Object.assign(new Error('Not removed.'), { code: 'CANCELLED' });
    await api.removeNvr(nvr.id, true);
  }
}
