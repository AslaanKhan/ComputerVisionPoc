/** How long the "Exit full screen" button stays visible after the mouse stops moving. */
const AWAKE_MS = 2500;

/**
 * Full screen: hides everything except the video and, where the browser allows, fills the whole screen.
 * One mode instead of two: a browser that refuses full screen (or an embedded page) still hides the menus.
 * The button, the floating exit button, F, Escape, or leaving the browser's full screen ends it.
 * @param {{ button: HTMLElement, exit: HTMLElement, isOn: () => boolean, set: (on: boolean) => void }} parts
 * @returns {{ toggle: (on?: boolean) => void }}
 */
export function wireFullScreen({ button, exit, isOn, set }) {
  let sleepTimer = null;

  const wake = () => {
    if (!isOn()) return;
    document.body.classList.add('wall-awake');
    clearTimeout(sleepTimer);
    sleepTimer = setTimeout(() => document.body.classList.remove('wall-awake'), AWAKE_MS);
  };

  const enterBrowserFullScreen = () => {
    if (document.fullscreenElement || !document.documentElement.requestFullscreen) return;
    document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => { /* menus stay hidden anyway */ });
  };

  const toggle = (on = !isOn()) => {
    if (on === isOn()) return;
    set(on);
    button.setAttribute('aria-pressed', String(on));
    if (on) {
      enterBrowserFullScreen();
      wake();
      exit.focus({ preventScroll: true });
      return;
    }
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    document.body.classList.remove('wall-awake');
    button.focus({ preventScroll: true });
  };

  button.addEventListener('click', () => toggle());
  exit.addEventListener('click', () => toggle(false));
  exit.addEventListener('focus', wake);
  document.addEventListener('pointermove', wake, { passive: true });
  // The browser's own Escape (or its "exit full screen" bar) leaves full screen without a key event here.
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && isOn()) toggle(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isOn() || document.querySelector('dialog[open], .menu, .layout-editor')) return;
    toggle(false);
  });
  return { toggle };
}
