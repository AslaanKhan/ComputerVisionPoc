// The recordings player as a full-screen video player: the picture fills the screen, the controls
// come with a tap or a move of the mouse and go again while it plays, and the timeline runs under
// it. The picture itself is the page's own stage (its player must never be moved in the page: that
// would start the recording again), so this wraps it and lays the controls over it.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { SPEEDS, speedLabel } from './clip-viewer.js';
import { dateOf, longDate, timeOfDay } from './clock.js';
import { attachGestures } from './gestures.js';
import { createDownloadPanel } from './download-panel.js';
import { createGoTo } from './go-to.js';
import { createFullscreen } from './fullscreen.js';
import { createStrip } from './strip.js';
import { datesBetween, eventBeside, offsetText } from './strip-model.js';

export const SKIP_SECS = 15;
const BIG_SKIP_SECS = 60;
/** A swipe across the whole picture moves this far. */
const SWIPE_SECS = 300;
const HIDE_AFTER_MS = 3000;
/** A list being chosen from is given longer. */
const HIDE_AFTER_LIST_MS = 15_000;
const TOAST_MS = 4000;
/** Quick skips are shown as one sum for this long. */
const SKIP_SHOWN_MS = 800;
/** An event is played from a little before it. */
const EVENT_LEAD_SECS = 5;
const PREVIEW_DELAY_MS = 120;
const ZOOM_KEY_STEP = 1.25;
/** The spacebar held this long is a hold, not play or pause. */
const KEY_HOLD_MS = 350;
const EDITABLE = 'input, textarea, select, [contenteditable]';
const BUSY = new Set(['starting', 'slow', 'searching']);

/**
 * @param {{ stage: HTMLElement, zoom: ReturnType<typeof import('../tile-tools.js').attachPictureZoom>,
 *   source: ReturnType<typeof import('./day-source.js').createDaySource>, limit: () => number,
 *   getContext: () => { nvrId: string, cameraNo: number|string|null, cameras: { cameraNo: number, name?: string }[],
 *     position: number|null, dayStart: number|null, controls: boolean, playable: boolean },
 *   togglePlay: () => void, holdFast: (on: boolean) => number|null, skip: (secs: number) => void, seek: (secs: number) => void, goTo: (secs: number) => void,
 *   openCamera: (cameraNo: number, secs: number) => void, onSpeed: (rate: number) => void,
 *   addBookmark: (secs: number) => Promise<unknown>, savePicture: () => Promise<boolean>,
 *   previewOf: (secs: number) => Promise<{ url: string, at: number }|null>,
 *   canDownload: () => boolean, onSaved: () => void, toggleSound: () => void, onScreen: () => void }} deps
 *   holdFast: plays faster while held (the speed, or null where it cannot); onScreen: full screen came or went
 */
export function createFullView(deps) {
  const { stage, zoom, source, limit, getContext } = deps;
  let state = 'idle';
  let hideTimer = null;
  let toastTimer = null;
  let skipTimer = null;
  let skipped = 0;
  let sliding = null; // the moment shown while sliding, or null
  let slideFrom = 0;
  let previewTimer = null;
  let previewSeq = 0;
  let spaceTimer = null; // the spacebar is down, and may become a hold
  let isHeld = false;

  const button = (className, name, label, onClick, attrs = {}) => el('button', {
    className: `rec-full-btn ${className}`, attrs: { type: 'button', title: label, 'aria-label': label, ...attrs },
    on: { click: () => { onClick(); wake(); } },
  }, [icon(name, { size: 24 })]);
  const isBusy = () => BUSY.has(state);
  const isPlaying = () => state === 'playing';
  const position = () => sliding ?? getContext().position ?? getContext().dayStart ?? limit();

  // ---- the parts ----
  const openButton = el('button', { className: 'rec-full-open', attrs: { type: 'button', title: 'Full screen (F)', 'aria-label': 'Full screen' }, on: { click: () => screen.enter() } }, [icon('corners-out', { size: 20 })]);
  const camera = el('select', { className: 'rec-full-select', attrs: { 'aria-label': 'Camera' }, on: { change: () => { camera.blur(); deps.openCamera(Number(camera.value), position()); wake(); } } });
  const clockTime = el('strong');
  const clockDay = el('span');
  const clock = el('button', {
    className: 'rec-full-clock', attrs: { type: 'button', title: 'Go to a time (G)', 'aria-label': 'Go to a time' }, on: { click: () => toggleGoTo() },
  }, [icon('clock', { size: 20 }), el('span', { className: 'rec-full-clock-text' }, [clockTime, clockDay])]);
  const play = button('rec-full-play', 'play', 'Play', () => deps.togglePlay());
  const back = button('rec-full-skip', 'arrow-counter-clockwise', `Back ${SKIP_SECS} seconds`, () => skip(-SKIP_SECS));
  const ahead = button('rec-full-skip', 'arrow-clockwise', `Forward ${SKIP_SECS} seconds`, () => skip(SKIP_SECS));
  [back, ahead].forEach((b) => b.append(el('span', { className: 'rec-full-secs', text: String(SKIP_SECS) })));
  const speed = el('select', { className: 'rec-full-select', attrs: { 'aria-label': 'Playback speed' }, on: { change: () => { speed.blur(); deps.onSpeed(Number(speed.value)); wake(); } } },
    SPEEDS.map((s) => el('option', { text: speedLabel(s), attrs: { value: String(s) } })));
  speed.value = '1';
  const sound = button('', 'speaker-high', 'Sound off', () => deps.toggleSound());
  sound.hidden = true;
  const bubbleImage = el('img', { attrs: { alt: '' } });
  bubbleImage.hidden = true;
  const bubbleTime = el('strong');
  const bubbleOffset = el('span');
  const bubbleHint = el('small', { text: 'Pull up to move slowly' });
  const bubble = el('div', { className: 'rec-full-bubble', attrs: { 'aria-hidden': 'true' } }, [bubbleImage, bubbleTime, bubbleOffset, bubbleHint]);
  bubble.hidden = true;
  const splash = el('div', { className: 'rec-full-splash', attrs: { 'aria-hidden': 'true' } });
  splash.hidden = true;
  const fast = el('div', { className: 'rec-full-fast', attrs: { role: 'status' } });
  fast.hidden = true;
  const toast = el('div', { className: 'rec-full-toast', attrs: { role: 'status' } });
  toast.hidden = true;

  const strip = createStrip({
    data: (secs) => source.around(secs), limit,
    onView: ({ from, to }) => { if (screen.isOn()) source.want(datesBetween(from, to)); },
    onSlide: (secs) => { if (secs === null) endSlide(); else showSlide(secs, true); },
    onHover: (at) => showHover(at),
    onPick: (secs) => deps.seek(secs),
    onRange: (range) => panel.setRange(range),
  });
  const panel = createDownloadPanel({
    camera: () => { const { nvrId, cameraNo } = getContext(); return typeof cameraNo === 'number' ? { nvrId, cameraNo } : null; },
    limit, canDownload: deps.canDownload, onSaved: deps.onSaved, say,
    onRange: (range) => { strip.setRange(range); if (range) strip.showAtLeast((range.to - range.from) * 2); wake(); },
  });

  // Any moment of any day, without scrolling to it.
  const goTo = createGoTo({
    source, limit, previewOf: deps.previewOf, onGo: (secs) => deps.goTo(secs), onChange: () => wake(),
    onToggle: (isOpen) => { element.classList.toggle('rec-player-goto', isOpen); wake(); },
  });

  const top = el('div', { className: 'rec-full-top' }, [
    button('', 'caret-left', 'Leave full screen', () => screen.exit()), camera, clock,
  ]);
  const middle = el('div', { className: 'rec-full-middle' }, [back, play, ahead]);
  const tools = el('div', { className: 'rec-full-tools' }, [
    button('', 'skip-back', 'Event before', () => toEvent(-1)), button('', 'skip-forward', 'Next event', () => toEvent(1)),
    button('rec-full-wide', 'magnifying-glass-minus', 'Show more time', () => strip.zoomBy(1 / 2)), button('rec-full-wide', 'magnifying-glass-plus', 'Show less time', () => strip.zoomBy(2)),
    el('span', { className: 'rec-full-gap' }), speed, sound,
    button('', 'bookmark-simple', 'Bookmark this moment', () => bookmark(), { 'data-perm': 'bookmarks.write', 'data-cap': 'recordings.bookmarks' }),
    button('', 'camera', 'Save this picture', () => picture()),
    button('', 'download-simple', 'Download part of this recording', () => { goTo.close(); if (panel.isOpen()) panel.close(); else panel.open(position()); }, { 'data-perm': 'exports.create', 'data-cap': 'recordings.export' }),
    button('rec-full-wide', 'corners-in', 'Leave full screen (F)', () => screen.exit()),
  ]);
  const bottom = el('div', { className: 'rec-full-bottom' }, [goTo.element, panel.element, tools, strip.element]);
  const ui = el('div', { className: 'rec-full-ui' }, [top, middle, bottom]);
  const element = el('div', { className: 'rec-player' }, [stage, openButton, splash, bubble, fast, toast, ui]);

  const screen = createFullscreen(element, {
    filledClass: 'rec-player-full',
    onChange: (on) => {
      gestures.reset();
      if (on) { refresh(); wake(); play.focus({ preventScroll: true }); } else { panel.close(); goTo.close(); zoom.reset(); openButton.focus({ preventScroll: true }); }
      deps.onScreen();
    },
  });

  // ---- showing and hiding ----
  /** Something is being done with the controls: a panel open, a slide under way. */
  const inUse = () => panel.isOpen() || goTo.isOpen() || sliding !== null;
  /** They go by themselves over a picture, playing or paused; not while it loads, ended or failed. */
  const mustStay = () => inUse() || !(isPlaying() || state === 'paused');
  function rest() { element.classList.remove('rec-player-awake'); }
  function wake() {
    element.classList.add('rec-player-awake');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!mustStay()) rest(); }, ui.querySelector('select:focus') ? HIDE_AFTER_LIST_MS : HIDE_AFTER_MS);
  }
  ui.addEventListener('focusin', () => { if (screen.isOn()) wake(); });

  function say(text) {
    clearTimeout(toastTimer);
    toast.textContent = text;
    toast.hidden = !text;
    toastTimer = setTimeout(() => { toast.hidden = true; }, TOAST_MS);
  }

  function drawClock(secs) {
    clockTime.textContent = timeOfDay(secs);
    clockDay.textContent = longDate(dateOf(secs));
  }

  function drawPlay() {
    const showsPause = isPlaying() || isBusy();
    const label = showsPause ? 'Pause' : 'Play';
    play.replaceChildren(icon(showsPause ? 'pause' : 'play', { size: 36 }));
    play.setAttribute('aria-label', label);
    play.setAttribute('title', label);
    element.classList.toggle('rec-player-busy', isBusy());
  }

  /** Everything that depends on the camera on screen. */
  function refresh() {
    const { cameras, cameraNo, controls } = getContext();
    camera.replaceChildren(...cameras.map((c) => el('option', { text: c.name || `Camera ${c.cameraNo}`, attrs: { value: String(c.cameraNo) } })));
    camera.value = String(cameraNo);
    speed.hidden = !controls;
    openButton.hidden = !getContext().playable;
    drawPlay();
    if (!screen.isOn()) return;
    const at = position();
    drawClock(at);
    strip.setTime(at);
  }

  // ---- doing ----
  function toggleGoTo() {
    if (goTo.isOpen()) { goTo.close(); return; }
    if (typeof getContext().cameraNo !== 'number') return;
    panel.close();
    goTo.open(position());
  }

  function skip(secs) {
    if (!getContext().playable || getContext().position === null) return;
    skipped = Math.sign(skipped) === Math.sign(secs) ? skipped + secs : secs;
    deps.skip(secs);
    splash.textContent = `${skipped < 0 ? '−' : '+'}${Math.abs(skipped)} s`;
    splash.classList.toggle('rec-full-splash-back', secs < 0);
    splash.hidden = false;
    clearTimeout(skipTimer);
    skipTimer = setTimeout(() => { splash.hidden = true; skipped = 0; }, SKIP_SHOWN_MS);
  }

  /** Puts the bubble over a point of the strip, kept whole on the screen (it grows with its picture). */
  let hoverX = null;
  function placeBubble() {
    if (hoverX === null) { bubble.style.left = ''; return; }
    const half = bubble.offsetWidth / 2;
    const left = hoverX + strip.element.getBoundingClientRect().left - element.getBoundingClientRect().left;
    bubble.style.left = `${Math.min(Math.max(left, half + 8), element.clientWidth - half - 8)}px`;
  }

  /** The nearest picture kept of a moment, once the finger or the mouse rests on it. */
  function showPicture(secs) {
    clearTimeout(previewTimer);
    const mine = (previewSeq += 1);
    previewTimer = setTimeout(async () => {
      const found = await deps.previewOf(secs).catch(() => null);
      if (mine !== previewSeq || bubble.hidden) return;
      bubbleImage.hidden = !found;
      if (found) bubbleImage.src = found.url;
      placeBubble();
    }, PREVIEW_DELAY_MS);
  }

  function hideBubble() {
    previewSeq += 1;
    clearTimeout(previewTimer);
    bubble.hidden = true;
    bubbleImage.hidden = true;
    hoverX = null;
  }

  /** The mouse rests on the strip: its moment and picture, above it. @param {{ secs: number, x: number }|null} at */
  function showHover(at) {
    if (sliding !== null) return;
    if (!at) { hideBubble(); return; }
    bubble.hidden = false;
    bubbleHint.hidden = true;
    bubbleTime.textContent = timeOfDay(at.secs);
    bubbleOffset.textContent = longDate(dateOf(at.secs));
    hoverX = at.x;
    placeBubble();
    showPicture(at.secs);
  }

  function showSlide(secs, onStrip = false) {
    if (sliding === null) slideFrom = getContext().position ?? secs;
    hoverX = null;
    placeBubble();
    bubbleHint.hidden = !onStrip;
    element.classList.add('rec-player-sliding');
    sliding = secs;
    bubble.hidden = false;
    bubbleTime.textContent = timeOfDay(secs);
    bubbleOffset.textContent = offsetText(secs - slideFrom);
    drawClock(secs);
    wake();
    showPicture(secs);
  }

  function endSlide() {
    sliding = null;
    element.classList.remove('rec-player-sliding');
    hideBubble();
    wake();
  }

  function toEvent(direction) {
    const at = position();
    // Playback starts a little before an event: the next one is looked for from the event itself.
    const event = eventBeside(source.around(at).events, at + EVENT_LEAD_SECS, direction);
    if (!event) { say(direction > 0 ? 'No later event found around this day.' : 'No earlier event found around this day.'); return; }
    deps.seek(Math.max(0, event.start - EVENT_LEAD_SECS));
  }

  function bookmark() {
    const at = position();
    deps.addBookmark(at).then(() => say(`Bookmark saved at ${timeOfDay(at)}.`), (err) => say(err.message));
  }

  function picture() {
    deps.savePicture().then((ok) => say(ok ? 'Picture saved.' : 'There is no picture to save yet.'), () => say('The picture could not be saved.'));
  }

  /** Faster while the picture or the spacebar is held; back to the speed before when it is let go. */
  function hold(on) {
    if (on === isHeld) return;
    const rate = deps.holdFast(on);
    isHeld = on && rate !== null;
    fast.hidden = !isHeld;
    if (isHeld) { fast.textContent = `${speedLabel(rate)} while you hold`; rest(); } else if (rate !== null) wake();
  }
  const canHold = () => isPlaying() && getContext().controls;

  const slideTo = (share) => Math.min(limit(), Math.round(slideFrom + share * SWIPE_SECS));
  const gestures = attachGestures(stage, {
    onTap: ({ touch }) => {
      if (!screen.isOn() || !touch) { if (getContext().playable) deps.togglePlay(); wake(); return; }
      if (element.classList.contains('rec-player-awake') && !inUse()) rest(); else wake();
    },
    onSkip: (side) => skip(side * SKIP_SECS),
    onHold: hold,
    canHold,
    onDouble: () => { if (getContext().playable) screen.toggle(); },
    onScrubStart: () => { slideFrom = getContext().position ?? 0; },
    onScrub: (share) => { const secs = slideTo(share); showSlide(secs); strip.preview(secs); },
    onScrubEnd: (cancelled) => {
      const secs = sliding;
      endSlide();
      if (secs === null) return;
      if (cancelled) strip.setTime(slideFrom); else deps.seek(secs);
    },
    onPinch: (factor, at) => {
      const rect = stage.getBoundingClientRect();
      zoom.zoomBy(factor, { x: rect.left + at.x, y: rect.top + at.y });
    },
    onPan: (dx, dy) => zoom.panBy(dx, dy),
    canScrub: () => screen.isOn() && getContext().position !== null,
    canPan: () => zoom.scale() > 1,
    canPinch: () => screen.isOn(),
  });
  element.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && screen.isOn()) wake(); });

  /** What a key does here. @returns {boolean} whether it was taken */
  function onKey(e) {
    const secs = e.shiftKey ? BIG_SKIP_SECS : SKIP_SECS;
    const actions = {
      ArrowLeft: () => skip(-secs), ArrowRight: () => skip(secs), f: () => screen.toggle(),
      '+': () => zoom.zoomBy(ZOOM_KEY_STEP), '=': () => zoom.zoomBy(ZOOM_KEY_STEP), '-': () => zoom.zoomBy(1 / ZOOM_KEY_STEP),
      k: () => deps.togglePlay(), g: screen.isOn() ? () => toggleGoTo() : null,
      Escape: screen.isOn() ? () => { if (goTo.isOpen()) goTo.close(); else if (panel.isOpen()) panel.close(); else screen.exit(); } : null,
    };
    const act = actions[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!act) return false;
    act();
    wake();
    return true;
  }
  /** The spacebar: let go soon it plays or pauses, held it plays faster. On another button it is that button's. */
  function onSpaceDown(e) {
    const button = e.target.closest?.('button');
    if (button && button !== play) return false;
    if (!e.repeat && spaceTimer === null) {
      spaceTimer = setTimeout(() => { if (canHold()) hold(true); }, KEY_HOLD_MS);
      if (screen.isOn()) wake();
    }
    return true;
  }
  function onKeyUp(e) {
    if (e.key !== ' ' || spaceTimer === null) return;
    clearTimeout(spaceTimer);
    spaceTimer = null;
    e.preventDefault();
    e.stopPropagation();
    if (isHeld) { hold(false); return; }
    deps.togglePlay();
    wake();
  }
  /** Another window, or the page hidden: the key's or the finger's end is never seen. */
  const letGo = () => { clearTimeout(spaceTimer); spaceTimer = null; gestures.reset(); hold(false); };

  const isShown = () => Boolean(element.getClientRects?.().length);
  const onKeyDown = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || !getContext().playable) return;
    if (e.target.closest?.(EDITABLE) && e.key !== 'Escape') return;
    // On the page itself the spacebar is the player's too, once something was played.
    const isPageSpace = e.key === ' ' && e.target === document.body && getContext().position !== null && isShown();
    if (!screen.isOn() && !element.contains(e.target) && !isPageSpace) return;
    if (e.key === ' ') { if (onSpaceDown(e)) { e.preventDefault(); e.stopPropagation(); } return; }
    if (!onKey(e)) return;
    e.preventDefault();
    e.stopPropagation(); // the wall's own shortcuts use some of these keys
  };
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', letGo);
  drawPlay();

  return Object.freeze({
    element,
    refresh,
    isOn: () => screen.isOn(),
    redraw: () => { if (screen.isOn()) { strip.redraw(); goTo.redraw(); } },
    /** @param {string} next  the player's state */
    setState(next) {
      state = next;
      element.classList.toggle('rec-player-paused', next === 'paused');
      if (isHeld && next !== 'playing' && !isBusy()) hold(false);
      drawPlay();
      wake();
    },
    /** @param {number} secs */
    setPosition(secs) {
      if (!screen.isOn() || sliding !== null) return;
      drawClock(secs);
      strip.setTime(secs);
    },
    /** @param {number} rate */
    setSpeed(rate) { speed.value = String(rate); },
    /** The sound button: shown where the recording has sound. @param {{ has: boolean, muted: boolean }} now */
    setSound({ has, muted }) {
      const label = muted ? 'Sound on' : 'Sound off';
      sound.hidden = !has;
      sound.replaceChildren(icon(muted ? 'speaker-slash' : 'speaker-high', { size: 24 }));
      sound.setAttribute('aria-label', label);
      sound.setAttribute('title', label);
    },
    say,
    destroy() {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', letGo);
      clearTimeout(spaceTimer);
      [hideTimer, toastTimer, skipTimer, previewTimer].forEach(clearTimeout);
      gestures.reset();
      panel.destroy();
      strip.destroy();
      screen.destroy();
    },
  });
}
