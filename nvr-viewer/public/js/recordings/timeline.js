// A 24-hour bar showing what a camera recorded on a day. Clicking it (or Enter on the
// keyboard) picks the moment to play from; a line shows where playback is.
import { el } from '../dom.js';
import { DAY_SECS, parseClock, timeOfDay } from './clock.js';
import { hoverCaption } from './previews.js';

/** Short events still get a visible mark, in % of the bar. */
const MIN_WIDTH_PCT = 0.25;
const KEY_STEP_SECS = 60;
const KEY_BIG_STEP_SECS = 600;
/** The pointer rests this long on the bar before its preview picture is asked for. */
const PREVIEW_DELAY_MS = 120;
export const TYPE_LABELS = Object.freeze({
  continuous: 'Recorded', motion: 'Motion', alarm: 'Alarm', event: 'Smart event', manual: 'Manual', other: 'Other',
});

/**
 * Spans of a day as positions on the bar.
 * @param {{ start: string, end: string, type: string }[]} segments  clock times
 * @param {number} dayStart  clock seconds of 00:00:00
 * @returns {{ left: number, width: number, type: string, start: number, end: number }[]}  left/width in %
 */
export function layoutSpans(segments, dayStart) {
  return segments.map((s) => {
    const start = Math.max(parseClock(s.start) ?? dayStart, dayStart);
    const end = Math.min(parseClock(s.end) ?? dayStart, dayStart + DAY_SECS);
    return { start, end, type: s.type };
  })
    .filter((s) => s.end > s.start)
    .map((s) => ({
      ...s,
      left: ((s.start - dayStart) / DAY_SECS) * 100,
      width: Math.max(((s.end - s.start) / DAY_SECS) * 100, MIN_WIDTH_PCT),
    }));
}

/**
 * Where playback should start for a picked moment: the moment itself when it was recorded,
 * otherwise the start of the next recording; null when nothing was recorded after it.
 * @param {{ start: number, end: number }[]} spans  clock seconds
 * @param {number} secs
 */
export function playableFrom(spans, secs) {
  if (spans.some((s) => secs >= s.start && secs < s.end)) return secs;
  const next = spans.filter((s) => s.start > secs).sort((a, b) => a.start - b.start)[0];
  return next ? next.start : null;
}

/**
 * Where a skip lands: the moment itself when it was recorded, otherwise over the gap, on in the
 * direction of the skip. With nothing recorded that way, the moment itself (the recorder says so).
 * @param {{ start: number, end: number }[]} spans  clock seconds
 * @param {number} target @param {number} delta  the skip, negative for back
 */
export function skipLanding(spans, target, delta) {
  if (!spans.length || spans.some((s) => target >= s.start && target < s.end)) return target;
  if (delta > 0) return playableFrom(spans, target) ?? target;
  const before = spans.filter((s) => s.end <= target).sort((a, b) => b.end - a.end)[0];
  return before ? Math.max(before.start, before.end + delta) : target;
}

/** Hour labels under a bar. */
export const hourScale = () => el('div', { className: 'rec-hours', attrs: { 'aria-hidden': 'true' } },
  Array.from({ length: 9 }, (_, i) => el('span', { text: String(i * 3).padStart(2, '0'), attrs: { style: `left:${(i * 3 / 24) * 100}%` } })));

/**
 * @param {{ onPick: (secs: number) => void, label?: string, compact?: boolean }} options
 */
export function createTimeline({ onPick, label = 'Recordings of the day', compact = false }) {
  let dayStart = 0;
  let spans = [];
  let cursor = null;
  const tracks = el('div', { className: 'rec-spans' });
  const playhead = el('div', { className: 'rec-playhead', attrs: { hidden: '' } });
  const hoverImg = el('img', { className: 'rec-hover-img', attrs: { alt: '', hidden: '' } });
  const hoverText = el('span', { className: 'rec-hover-text' });
  const hover = el('div', { className: 'rec-hover', attrs: { hidden: '' } }, [hoverImg, hoverText]);
  /** (secs) => the nearest preview picture, when the server keeps them (setPreview). */
  let previewOf = null;
  let previewSeq = 0;
  let previewTimer = null;
  const bar = el('div', {
    className: 'rec-bar',
    attrs: { role: 'slider', tabindex: '0', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': String(DAY_SECS - 1) },
  }, [tracks, playhead, hover]);
  const element = el('div', { className: `rec-timeline${compact ? ' rec-timeline-compact' : ''}` }, [bar, compact ? null : hourScale()]);

  const secsAt = (clientX) => {
    const r = bar.getBoundingClientRect();
    const frac = Math.min(Math.max((clientX - r.left) / Math.max(r.width, 1), 0), 0.99999);
    return dayStart + Math.floor(frac * DAY_SECS);
  };
  const place = (node, secs) => { node.style.left = `${((secs - dayStart) / DAY_SECS) * 100}%`; };
  const setCursor = (secs) => {
    cursor = Math.min(Math.max(secs, dayStart), dayStart + DAY_SECS - 1);
    bar.setAttribute('aria-valuenow', String(cursor - dayStart));
    bar.setAttribute('aria-valuetext', timeOfDay(cursor));
  };

  /** Shows the picture nearest the hovered moment, once the pointer rests (not for every pixel). */
  const showPreview = (secs) => {
    clearTimeout(previewTimer);
    if (!previewOf) return;
    const seq = (previewSeq += 1);
    previewTimer = setTimeout(async () => {
      const picture = await previewOf(secs).catch(() => null);
      if (seq !== previewSeq) return;
      hoverImg.hidden = !picture;
      if (picture) hoverImg.src = picture.url;
      hoverText.textContent = hoverCaption(secs, picture);
    }, PREVIEW_DELAY_MS);
  };

  bar.addEventListener('pointermove', (e) => {
    const secs = secsAt(e.clientX);
    hover.hidden = false;
    hoverText.textContent = timeOfDay(secs);
    place(hover, secs);
    showPreview(secs);
  });
  bar.addEventListener('pointerleave', () => {
    hover.hidden = true;
    previewSeq += 1;
    clearTimeout(previewTimer);
  });
  bar.addEventListener('click', (e) => { setCursor(secsAt(e.clientX)); onPick(cursor); });
  bar.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? KEY_BIG_STEP_SECS : KEY_STEP_SECS;
    const moves = { ArrowRight: step, ArrowUp: step, ArrowLeft: -step, ArrowDown: -step };
    if (e.key in moves) setCursor((cursor ?? dayStart) + moves[e.key]);
    else if (e.key === 'Home') setCursor(dayStart);
    else if (e.key === 'End') setCursor(dayStart + DAY_SECS - 1);
    else if (e.key === 'Enter' || e.key === ' ') onPick(cursor ?? dayStart);
    else return;
    e.preventDefault();
    place(playhead, cursor);
    playhead.hidden = false;
  });

  return Object.freeze({
    element,
    /** @param {number} start clock seconds of the day's 00:00 @param {{ start: string, end: string, type: string }[]} segments */
    setDay(start, segments) {
      dayStart = start;
      spans = layoutSpans(segments, start);
      tracks.replaceChildren(...spans.map((s) => el('div', {
        className: `rec-span rec-type-${s.type}`,
        attrs: { style: `left:${s.left}%;width:${s.width}%`, title: `${TYPE_LABELS[s.type] ?? 'Recorded'} ${timeOfDay(s.start)}–${timeOfDay(s.end)}` },
      })));
      element.classList.toggle('rec-empty', spans.length === 0);
    },
    /**
     * Turns hover pictures on (or off with null).
     * @param {((secs: number) => Promise<{ url: string, at: number }|null>)|null} fn
     */
    setPreview(fn) {
      previewOf = fn;
      if (fn) return;
      previewSeq += 1;
      clearTimeout(previewTimer);
      hoverImg.hidden = true;
    },
    /** The spans shown, in clock seconds. */
    spans: () => spans,
    /** @param {number|null} secs  where playback is, or null to hide the line */
    setPlayhead(secs) {
      playhead.hidden = secs === null;
      if (secs !== null) { place(playhead, secs); setCursor(secs); }
    },
  });
}
