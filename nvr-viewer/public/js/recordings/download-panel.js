// Download part of a recording from the full-screen player: From and To as times, or as handles on
// the timeline (strip.js). The server saves it as MP4 like "Save as MP4" on the page does, and the
// file downloads by itself once it is ready.
import { el } from '../dom.js';
import { clipDuration, clipsApi, downloadClip } from '../clips-api.js';
import { formatClock, parseClock } from './clock.js';
import { exportProgressText } from './saved-videos.js';

const POLL_MS = 2000;
const DEFAULT_SECS = 60;
const MAX_SECS = 1800;
const ERRORS_IN_A_ROW = 5;

/**
 * A From/To pair kept inside what may be saved, or why not.
 * @param {number|null} from @param {number|null} to  clock seconds @param {{ maxSecs?: number, limit: number }} rules
 * @returns {{ ok: true, secs: number } | { ok: false, reason: string }}
 */
export function checkRange(from, to, { maxSecs = MAX_SECS, limit }) {
  if (from === null || to === null) return { ok: false, reason: 'Enter a start and an end time.' };
  if (to <= from) return { ok: false, reason: 'The end must be after the start.' };
  if (to > limit) return { ok: false, reason: 'That time has not been recorded yet.' };
  if (to - from > maxSecs) return { ok: false, reason: `Download at most ${Math.round(maxSecs / 60)} minutes at a time.` };
  return { ok: true, secs: to - from };
}

/** A date-and-time box's value as clock seconds (browsers leave ":00" seconds out). */
export const boxSecs = (value) => parseClock(String(value).length === 16 ? `${value}:00` : String(value).slice(0, 19));

/**
 * @param {{ camera: () => { nvrId: string, cameraNo: number }|null, limit: () => number,
 *   canDownload: () => boolean, onRange: (range: { from: number, to: number }|null) => void,
 *   onSaved: () => void, say: (text: string) => void,
 *   api?: typeof clipsApi, download?: (id: string) => void }} deps
 */
export function createDownloadPanel({ camera, limit, canDownload, onRange, onSaved, say, api = clipsApi, download = downloadClip }) {
  const box = (label) => el('input', { className: 'rec-full-time', attrs: { type: 'datetime-local', step: '1', 'aria-label': label }, on: { change: () => fromBoxes() } });
  const from = box('Download from');
  const to = box('Download until');
  const length = el('span', { className: 'rec-full-length', attrs: { role: 'status' } });
  const go = el('button', { className: 'rec-full-go', text: 'Download', attrs: { type: 'button' }, on: { click: () => start() } });
  const cancel = el('button', { className: 'rec-full-text', text: 'Close', attrs: { type: 'button' }, on: { click: () => close() } });
  const element = el('div', { className: 'rec-full-download', attrs: { role: 'group', 'aria-label': 'Part to download' } }, [
    el('label', {}, [el('span', { text: 'From' }), from]),
    el('label', {}, [el('span', { text: 'To' }), to]),
    length, go, cancel,
  ]);
  element.hidden = true;
  let range = null;
  let timer = null;
  let saving = null; // the clip being saved

  function show() {
    const checked = range ? checkRange(range.from, range.to, { limit: limit() }) : checkRange(boxSecs(from.value), boxSecs(to.value), { limit: limit() });
    if (!saving) {
      length.textContent = checked.ok ? clipDuration(checked.secs) : checked.reason;
      go.disabled = !checked.ok;
    }
    return checked;
  }

  /** The handles moved: a range that got too long keeps the end that moved. */
  function setRange(next) {
    const fromMoved = range && next.from !== range.from;
    const isLong = next.to - next.from > MAX_SECS;
    range = !isLong ? next : fromMoved ? { from: next.from, to: next.from + MAX_SECS } : { from: next.to - MAX_SECS, to: next.to };
    from.value = formatClock(range.from);
    to.value = formatClock(range.to);
    onRange(range);
    show();
  }

  function fromBoxes() {
    const next = { from: boxSecs(from.value), to: boxSecs(to.value) };
    const isSound = next.from !== null && next.to !== null && next.to > next.from;
    range = isSound ? next : null;
    onRange(range);
    show();
  }

  function finish(text) {
    clearTimeout(timer);
    saving = null;
    say(text);
    show();
  }

  function follow(id, errors = 0) {
    timer = setTimeout(async () => {
      let clip;
      try { clip = await api.status(id); } catch (err) {
        if (errors + 1 >= ERRORS_IN_A_ROW) finish(`Lost sight of the download: ${err.message} Look under Saved videos.`);
        else follow(id, errors + 1);
        return;
      }
      if (clip.state === 'failed') { finish(`Not downloaded: ${clip.error || 'the recorder stopped sending.'}`); return; }
      if (clip.state !== 'done') {
        length.textContent = `Getting it from the recorder… ${exportProgressText(clip)}`.trim();
        follow(id);
        return;
      }
      onSaved();
      if (canDownload()) download(id);
      const done = canDownload() ? 'Downloaded.' : 'Saved. It is under Saved videos on the Recordings page.';
      finish(clip.partial ? `${done} Only part of it arrived: the recorder sent no more.` : done);
    }, POLL_MS);
  }

  async function start() {
    const at = camera();
    const checked = show();
    if (!at || !checked.ok || saving) return;
    saving = 'starting';
    go.disabled = true;
    length.textContent = 'Asking the recorder…';
    try {
      const clip = await api.startExport(at.nvrId, at.cameraNo, formatClock(range.from), formatClock(range.to));
      saving = clip.id;
      onSaved();
      follow(clip.id);
    } catch (err) {
      finish(err.message);
    }
  }

  function close() {
    element.hidden = true;
    range = null;
    onRange(null);
    if (saving) say('Still saving. It downloads when it is ready.');
  }

  return Object.freeze({
    element,
    isOpen: () => !element.hidden,
    /** Opens on the minute from a moment. @param {number} secs */
    open(secs) {
      element.hidden = false;
      const start0 = Math.max(0, Math.min(secs, limit() - DEFAULT_SECS));
      setRange({ from: start0, to: start0 + DEFAULT_SECS });
    },
    close,
    setRange,
    destroy() { clearTimeout(timer); saving = null; },
  });
}
