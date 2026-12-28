// One live camera on a phone, like a video player: the picture fills the screen, upright or sideways,
// and the buttons come with a tap and go again by themselves. Where the browser has no full screen
// (iPhone), the page itself is filled. The tile never moves in the page: that would restart its video.
import { el } from './dom.js';
import { icon } from './icons.js';
import { createFullscreen } from './recordings/fullscreen.js';

/** A phone held either way. A narrow window on a computer is not one: full screen would widen it. */
export const PHONE_QUERY = '(pointer: coarse) and (max-width: 720px), (pointer: coarse) and (max-height: 480px)';
export const HIDE_AFTER_MS = 3000;
/** While one of these shows, the way back and the buttons stay: no picture yet, a problem, an open menu. */
const STAY = '.loading, .replaying, .failed, .down, .offline, .waiting';

/**
 * @param {{ host: HTMLElement, onLeave: () => void, onTurn?: () => void, phone?: MediaQueryList|null }} deps
 *   host: the wall; onLeave: the person went back (the button, the phone's back gesture);
 *   onTurn: the screen became a phone's, or stopped being one
 */
export function createPhoneView({ host, onLeave, onTurn = () => {}, phone = globalThis.matchMedia?.(PHONE_QUERY) ?? null }) {
  const root = document.documentElement;
  let hideTimer = null;

  const mustStay = () => Boolean(host.querySelector(STAY)) || host.querySelector('.tile-more')?.getAttribute('aria-expanded') === 'true';
  const rest = () => { clearTimeout(hideTimer); root.classList.remove('phone-awake'); };
  function wake() {
    root.classList.add('phone-awake');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (mustStay()) wake(); else rest(); }, HIDE_AFTER_MS);
  }

  const back = el('button', {
    className: 'phone-back', attrs: { type: 'button', title: 'Back to all cameras', 'aria-label': 'Back to all cameras' },
    on: { click: (e) => { e.stopPropagation(); onLeave(); } },
  }, [icon('caret-left', { size: 24 })]);
  host.append(back);

  const screen = createFullscreen(root, {
    filledClass: 'phone-view',
    onChange: (on) => { if (on) { wake(); return; } rest(); onLeave(); },
  });

  host.addEventListener('click', (e) => {
    if (!screen.isOn()) return;
    const onButton = Boolean(e.target.closest?.('button'));
    if (!onButton && root.classList.contains('phone-awake') && !mustStay()) rest(); else wake();
  });
  phone?.addEventListener?.('change', () => onTurn());

  return Object.freeze({
    isOn: screen.isOn,
    /**
     * Opens when one camera is enlarged on a phone. Once open it stays so however the phone is turned.
     * Must run in the tap that enlarged it: browsers give full screen only then.
     * @param {boolean} isEnlarged
     */
    sync(isEnlarged) {
      if (isEnlarged && !screen.isOn() && phone?.matches) screen.enter();
      if (!isEnlarged && screen.isOn()) screen.exit();
    },
  });
}
