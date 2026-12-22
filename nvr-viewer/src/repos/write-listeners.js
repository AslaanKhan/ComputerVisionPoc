// Who hears that the saved recorders changed (an add, an edit or a removal): the ISUP key sync sends
// the gateway its key list again. Listeners live on the repository root, so every request-bound copy
// (forScope, bindScope) tells the same listeners. Certificate changes are not told: no key moves.

/**
 * @param {{ warn: Function }|null} [logger]
 * @returns {{ onWrite: (listener: () => void) => () => void, tell: () => void }}
 *   onWrite: adds a listener and answers its removal; tell: calls every listener (a throwing one is
 *   logged, never passed to the writer)
 */
export function createWriteListeners(logger = null) {
  const listeners = new Set();
  return Object.freeze({
    onWrite(listener) {
      if (typeof listener !== 'function') throw new TypeError('onWrite needs a function');
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    tell() {
      for (const listener of listeners) {
        try { listener(); } catch (err) { logger?.warn?.(`A recorder change listener failed: ${err.message}`); }
      }
    },
  });
}
