// "Save as MP4" for part of a recording, and the list of videos saved on the server (clips
// recorded from live tiles and saved recordings): play at any speed, download, delete.
import { el } from '../dom.js';
import { clipDuration, clipsApi, downloadClip } from '../clips-api.js';
import { bytes } from '../format.js';
import { createClipViewer } from './clip-viewer.js';
import { parseClock, timeOfDay } from './clock.js';
import { guestLinks as defaultGuestLinks, LINK_MADE } from '../share/item-link.js';

const POLL_MS = 3000;
const SAVING = 'Saving. It appears below; download it when it is ready.';
const DEFAULT_EXPORT_SECS = 60;
const TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/;

/**
 * The time range to save on a day, from two "HH:MM[:SS]" inputs.
 * @param {string} date "YYYY-MM-DD" @param {string} from @param {string} to @param {number} maxSecs
 * @returns {{ start?: string, end?: string, error?: string }}
 */
export function exportRange(date, from, to, maxSecs) {
  const full = (t) => (TIME_RE.test(t) ? (t.length === 5 ? `${t}:00` : t) : null);
  const f = full(String(from ?? ''));
  const t = full(String(to ?? ''));
  if (!f || !t) return { error: 'Enter a start and an end time.' };
  const start = `${date}T${f}`;
  const end = `${date}T${t}`;
  const secs = parseClock(end) - parseClock(start);
  if (!Number.isFinite(secs)) return { error: 'Choose a day first.' };
  if (secs <= 0) return { error: 'The end must be after the start (on the same day).' };
  if (secs > maxSecs) return { error: `Save at most ${Math.round(maxSecs / 60)} minutes at a time.` };
  return { start, end };
}

/** "YYYYMMDDTHHMMSS" as "YYYY-MM-DD HH:MM:SS". */
const stampText = (s) => (/^\d{8}T\d{6}$/.test(s)
  ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}` : '');

/**
 * A saved recording's time span. After a server restart its details are gone: the start then
 * comes from the id's stamp, and the end is left out.
 */
function recordingSpan(meta, stamp) {
  if (meta?.start && meta?.end) return `${String(meta.start).replace('T', ' ')} to ${timeOfDay(parseClock(meta.end) ?? 0)}`;
  return stampText(stamp);
}

/**
 * One line for a saved video in the list.
 * @param {{ kind: string, state: string, source: number, meta?: object, size?: number, error?: string, id: string }} clip
 * @param {(nvrId: string) => string} recorderName
 */
export function savedLabel(clip, recorderName) {
  const where = recorderName(clip.nvrId);
  const stamp = clip.id.split('_')[3] ?? '';
  const what = clip.kind === 'rec' ? `Camera ${clip.meta?.cameraNo ?? clip.source}, ${recordingSpan(clip.meta, stamp)}` : `Live clip, stream ${clip.source}`;
  const when = clip.kind === 'rec' || !stamp ? '' : ` (${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)} ${stamp.slice(9, 11)}:${stamp.slice(11, 13)})`;
  return `${where ? `${where} · ` : ''}${what}${when}`;
}

/** How long a saved recording was asked to be, in seconds (null when not known). */
const askedSecs = (clip) => {
  const start = parseClock(clip.meta?.start);
  const end = parseClock(clip.meta?.end);
  return start !== null && end !== null ? end - start : clip.maxSecs ?? null;
};

/**
 * How far an export has got, or how much of the time asked for a saved one holds.
 * @param {{ kind: string, state: string, receivedSecs?: number|null, parts?: number, partial?: boolean, maxSecs?: number|null, meta?: object }} clip
 * @returns {string} '' when there is nothing to add
 */
export function exportProgressText(clip) {
  if (clip.kind !== 'rec' || typeof clip.receivedSecs !== 'number') return '';
  const asked = askedSecs(clip);
  const of = asked ? ` of ${clipDuration(asked)}` : '';
  if (clip.state === 'recording' || clip.state === 'stopping') {
    return `${clipDuration(clip.receivedSecs)}${of}${clip.parts > 1 ? ` (part ${clip.parts}: the recorder sends it in pieces)` : ''}`;
  }
  return clip.state === 'done' && clip.partial ? `Only ${clipDuration(clip.receivedSecs)}${of} arrived: the recorder sent no more` : '';
}

const stateText = (clip) => {
  const extra = exportProgressText(clip);
  return ({
    recording: clip.kind === 'rec' ? `Saving…${extra ? ` ${extra}` : ''}` : 'Recording…',
    stopping: 'Finishing…',
    failed: clip.error || 'Not saved',
    done: `${clip.size ? bytes(clip.size) : 'Saved'}${extra ? ` · ${extra}` : ''}`,
  }[clip.state] ?? clip.state);
};

/**
 * @param {{ getContext: () => { nvrId: string, cameraNo: number|string|null, date: string, position: number|null, playback: boolean },
 *   recorderName: (nvrId: string) => string, evidence?: { element: HTMLElement, openFor: Function, refresh: Function, destroy: Function },
 *   guestLinks?: { can: Function, open: Function } }} deps
 *   evidence: the evidence packs panel (evidence.js), offered for each saved recording;
 *   guestLinks: "Guest link…" for a saved video (share/item-link.js; signed in only)
 * @returns {{ exportRow: HTMLElement, savedSection: HTMLElement, refresh: () => Promise<void>, update: () => void, destroy: () => void }}
 */
export function createSavedVideos({ getContext, recorderName, evidence = null, guestLinks = defaultGuestLinks }) {
  const from = el('input', { className: 'rec-date rec-time', attrs: { type: 'time', step: '1', 'aria-label': 'Save from' } });
  const to = el('input', { className: 'rec-date rec-time', attrs: { type: 'time', step: '1', 'aria-label': 'Save until' } });
  const note = el('span', { className: 'rec-export-note', attrs: { role: 'status' } });
  const hereButton = el('button', {
    className: 'rec-btn', text: 'From the playhead', attrs: { type: 'button', title: 'Start at where the video is now, for one minute' },
    on: { click: () => fillFromPlayhead() },
  });
  const saveButton = el('button', { className: 'rec-btn', text: 'Save as MP4', attrs: { type: 'button' }, on: { click: () => startExport() } });
  const exportRow = el('div', { className: 'rec-export', attrs: { 'data-perm': 'exports.create', 'data-cap': 'recordings.export' } }, [
    el('span', { className: 'rec-export-label', text: 'Save part of this recording' }),
    el('label', { className: 'rec-field rec-field-inline' }, [el('span', { text: 'From' }), from]),
    el('label', { className: 'rec-field rec-field-inline' }, [el('span', { text: 'To' }), to]),
    hereButton, saveButton, note,
  ]);
  const viewer = createClipViewer();
  const list = el('ul', { className: 'rec-saved-list' });
  const empty = el('p', { className: 'rec-saved-empty', text: 'Nothing saved yet. Use Record on a live camera, or Save as MP4 above.' });
  const savedSection = el('section', { className: 'rec-saved', attrs: { 'aria-labelledby': 'rec-saved-title' } }, [
    el('h3', { className: 'rec-saved-title', text: 'Saved videos', attrs: { id: 'rec-saved-title' } }),
    viewer.element, empty, list, evidence?.element ?? null,
  ]);
  let maxExportSecs = 1800;
  let available = true;
  let poll = null;
  let alive = true;
  let watching = null; // the export started here, until it is done (the note follows it)

  const say = (text, isError = false) => { note.textContent = text; note.classList.toggle('rec-status-error', isError); };

  function fillFromPlayhead() {
    const { position } = getContext();
    if (position === null) { say('Play the recording first, then press this.', true); return; }
    from.value = timeOfDay(position);
    to.value = timeOfDay(Math.min(position + DEFAULT_EXPORT_SECS, Math.floor(position / 86400) * 86400 + 86399));
    say('');
  }

  async function startExport() {
    const ctx = getContext();
    if (!ctx.playback || typeof ctx.cameraNo !== 'number') { say('Choose one camera whose recordings can be played.', true); return; }
    const range = exportRange(ctx.date, from.value, to.value, maxExportSecs);
    if (range.error) { say(range.error, true); return; }
    saveButton.disabled = true;
    say('Asking the recorder for the recording…');
    try {
      const started = await clipsApi.startExport(ctx.nvrId, ctx.cameraNo, range.start, range.end);
      watching = started?.id ?? null;
      say(SAVING);
      await refresh();
    } catch (err) {
      say(err.message, true);
    } finally {
      saveButton.disabled = false;
    }
  }

  const action = (text, title, onClick, need = {}) => el('button', {
    className: 'rec-btn rec-btn-small', text, attrs: { type: 'button', title, 'aria-label': `${title}: ${text}`, ...need }, on: { click: onClick },
  });

  async function shareClip(clip, label) {
    try {
      if (await guestLinks.open({ kind: 'clip', id: clip.id, label })) say(LINK_MADE);
    } catch (err) {
      say(err.message, true);
    }
  }

  /** "Guest link…" for a finished video the person may share (never with sign-in off). */
  function linkAction(clip, label) {
    if (clip.state !== 'done') return null;
    const cameraNo = clip.kind === 'rec' ? Number(clip.meta?.cameraNo ?? clip.source) : undefined;
    if (!guestLinks.can('clip', { nvrId: clip.nvrId, cameraNo: Number.isInteger(cameraNo) ? cameraNo : undefined })) return null;
    return action('Guest link…', label, () => shareClip(clip, label));
  }

  function row(clip) {
    const label = savedLabel(clip, recorderName);
    const busy = clip.state === 'recording' || clip.state === 'stopping';
    return el('li', { className: `rec-saved-item rec-saved-${clip.state}` }, [
      el('span', { className: 'rec-saved-name', text: label }),
      el('span', { className: 'rec-saved-state', text: stateText(clip) }),
      clip.state === 'done' ? action('Play', label, () => viewer.open(clipsApi.fileUrl(clip.id), label)) : null,
      clip.state === 'done' ? action('Download', label, () => downloadClip(clip.id)) : null,
      linkAction(clip, label),
      clip.state === 'done' && clip.kind === 'rec' && evidence ? action('Evidence pack', label, () => evidence.openFor(clip, label), { 'data-perm': 'evidence.create', 'data-cap': 'recordings.evidence' }) : null,
      busy ? action('Stop', label, () => clipsApi.stop(clip.id).then(refresh, (err) => say(err.message, true))) : null,
      busy ? null : action('Delete', label, () => clipsApi.remove(clip.id).then(refresh, (err) => say(err.message, true))),
    ]);
  }

  function schedule(hasBusy) {
    clearTimeout(poll);
    poll = alive && hasBusy ? setTimeout(() => { refresh(); }, POLL_MS) : null;
  }

  async function refresh() {
    evidence?.refresh();
    try {
      const data = await clipsApi.list();
      if (!alive) return;
      available = data.available;
      maxExportSecs = data.maxExportSecs ?? maxExportSecs;
      const clips = data.clips ?? [];
      list.replaceChildren(...clips.map(row));
      followExport(clips);
      empty.hidden = clips.length > 0;
      if (!available) empty.textContent = data.reason;
      update();
      schedule(clips.some((c) => c.state === 'recording' || c.state === 'stopping'));
    } catch (err) {
      empty.hidden = false;
      empty.textContent = err.message;
    }
  }

  /** Once the export started here has finished, the note says so instead of "Saving…". */
  function followExport(clips) {
    if (!watching) return;
    const clip = clips.find((c) => c.id === watching);
    if (clip && (clip.state === 'recording' || clip.state === 'stopping')) return;
    watching = null;
    if (note.textContent !== SAVING) return; // the person has moved on to something else
    if (!clip) say('');
    else if (clip.state === 'failed') say(`Not saved: ${clip.error || 'the recorder stopped sending'}.`, true);
    else say(clip.partial ? 'Saved, but only part of it arrived. See below.' : 'Saved. Download it below.');
  }

  /** Shows the export row only for a single camera whose recordings can be played and saved. */
  function update() {
    const ctx = getContext();
    exportRow.hidden = !(available && ctx.playback && typeof ctx.cameraNo === 'number');
  }

  function destroy() {
    alive = false;
    clearTimeout(poll);
    viewer.close();
    evidence?.destroy();
  }

  return Object.freeze({ exportRow, savedSection, refresh, update, destroy });
}
