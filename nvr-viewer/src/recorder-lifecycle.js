// What a saved recorder leaves behind on this server besides its entry: settings backups and
// change records (src/settings-change) and Live alerts state with the recorder's own trigger
// documents (src/alerts). When the entry is removed, or now points at another device (its brand,
// address or Registration ID changed), that state is deleted so an old document is never written
// to a different recorder. While Live alerts still have triggers changed on the recorder, such an
// edit or removal waits until they are put back (turning alerts off), unless removal is forced.

const IDENTITY_KEYS = Object.freeze(['vendor', 'host', 'registrationId']);

export const ALERTS_CHANGED_TEXT = 'Live alerts still have this recorder\'s event settings changed. Turn Live alerts '
  + 'off first, so the recorder\'s own settings are put back; then change or remove the recorder.';

/** Whether an edit makes the saved entry point at a possibly different device. @param {object} old @param {object} next */
export const identityChanged = (old, next) => IDENTITY_KEYS.some((k) => String(old?.[k] ?? '') !== String(next?.[k] ?? ''));

/**
 * @param {{ settingsChanges?: { forget: (id: string) => Promise<unknown> }|null,
 *   alerts?: { hasChanges: (id: string) => boolean|Promise<boolean>, forget: (id: string) => Promise<unknown> }|null,
 *   serverLink?: { forget: (id: string) => Promise<unknown> }|null }} deps
 */
export function createRecorderLifecycle({ settingsChanges = null, alerts = null, serverLink = null } = {}) {
  return Object.freeze({
    /** Why the recorder's identity may not change or the entry be removed now ('' when it may). @returns {Promise<string>} */
    blockReason: async (nvrId) => ((await alerts?.hasChanges?.(nvrId)) ? ALERTS_CHANGED_TEXT : ''),
    /** Deletes the recorder's settings backups and Live alerts state. */
    async forget(nvrId) {
      await settingsChanges?.forget(nvrId);
      await alerts?.forget(nvrId);
      await serverLink?.forget(nvrId);
    },
  });
}
