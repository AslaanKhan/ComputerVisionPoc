// Full screen for one element of the page. Where the browser has no full screen for page elements
// (iPhone), the element fills the page instead; both leave the same way.

const requestOf = (node) => node.requestFullscreen ?? node.webkitRequestFullscreen ?? null;
const elementNow = () => document.fullscreenElement ?? document.webkitFullscreenElement ?? null;

/**
 * @param {HTMLElement} node @param {{ filledClass: string, onChange: (on: boolean) => void }} opts
 *   filledClass: put on the element (and "-page" on <html>) while it fills the page
 */
export function createFullscreen(node, { filledClass, onChange }) {
  let on = false;
  let isOurs = false; // the browser's full screen was entered here (the page may already have been in it)

  function set(next) {
    if (next === on) return;
    on = next;
    node.classList.toggle(filledClass, on);
    document.documentElement.classList.toggle(`${filledClass}-page`, on);
    onChange(on);
  }

  async function enter() {
    // The page layout first, so the player is whole even if the browser refuses full screen.
    set(true);
    const request = requestOf(node);
    if (!request || elementNow() === node) return;
    try {
      await request.call(node, { navigationUI: 'hide' });
      isOurs = true;
      if (!on) { exitNative(); return; }
      await globalThis.screen?.orientation?.lock?.('landscape');
    } catch { /* refused, or this device does not turn: the player fills the page */ }
  }

  function exitNative() {
    if (!isOurs || elementNow() !== node) return;
    isOurs = false;
    try { Promise.resolve((document.exitFullscreen ?? document.webkitExitFullscreen)?.call(document)).catch(() => undefined); } catch { /* already out */ }
  }

  function exit() {
    exitNative();
    set(false);
  }

  // Leaving with Esc or the phone's back gesture.
  const onNative = () => {
    if (elementNow()) return;
    isOurs = false;
    set(false);
  };
  document.addEventListener('fullscreenchange', onNative);
  document.addEventListener('webkitfullscreenchange', onNative);

  return Object.freeze({
    enter,
    exit,
    toggle: () => (on ? exit() : enter()),
    isOn: () => on,
    destroy() {
      exit();
      document.removeEventListener('fullscreenchange', onNative);
      document.removeEventListener('webkitfullscreenchange', onNative);
    },
  });
}
