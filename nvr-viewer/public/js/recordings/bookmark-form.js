// The small form that adds or changes a bookmark: a time (or a range on the same day) and a note.
// Used on the timeline ("Bookmark this moment") and in the Bookmarks list ("Edit").
import { el } from '../dom.js';
import { parseClock } from './clock.js';

export const NOTE_MAX = 1000;
const TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/;
const full = (t) => (TIME_RE.test(t) ? (t.length === 5 ? `${t}:00` : t) : null);

/**
 * The bookmark's times from the form: a moment, or a range when "To" is filled in.
 * @param {string} date "YYYY-MM-DD" @param {string} from "HH:MM[:SS]" @param {string} [to] "" for a moment
 * @returns {{ start?: string, end?: string|null, error?: string }}
 */
export function bookmarkTimes(date, from, to = '') {
  const f = full(String(from ?? '').trim());
  if (!f) return { error: 'Enter the time to mark.' };
  const start = `${date}T${f}`;
  if (parseClock(start) === null) return { error: 'Choose a day first.' };
  const toText = String(to ?? '').trim();
  if (!toText) return { start, end: null };
  const t = full(toText);
  if (!t) return { error: 'Enter the end time, or leave it empty to mark one moment.' };
  const end = `${date}T${t}`;
  if (parseClock(end) <= parseClock(start)) return { error: 'The end must be after the start (on the same day).' };
  return { start, end };
}

/**
 * @param {{ submitLabel: string, onSubmit: (value: { start: string, end: string|null, note: string }) => Promise<void>,
 *   onCancel?: () => void }} deps  onSubmit throws with a plain message when it fails
 * @returns {{ element: HTMLElement, open: (v: { date: string, from: string, to?: string, note?: string }) => void, close: () => void }}
 */
export function createBookmarkForm({ submitLabel, onSubmit, onCancel = () => undefined }) {
  const from = el('input', { className: 'rec-date rec-time', attrs: { type: 'time', step: '1', 'aria-label': 'Bookmark from', required: '' } });
  const to = el('input', { className: 'rec-date rec-time', attrs: { type: 'time', step: '1', 'aria-label': 'Bookmark until (optional)' } });
  const note = el('textarea', {
    className: 'rec-bm-note', attrs: { rows: '2', maxlength: String(NOTE_MAX), 'aria-label': 'Note', placeholder: 'What happened here? (optional)' },
  });
  const status = el('span', { className: 'rec-export-note', attrs: { role: 'status' } });
  const save = el('button', { className: 'rec-btn rec-btn-main', text: submitLabel, attrs: { type: 'submit' } });
  const cancel = el('button', { className: 'rec-btn', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => { close(); onCancel(); } } });
  const element = el('form', { className: 'rec-bm-form', attrs: { hidden: '', novalidate: '' } }, [
    el('div', { className: 'rec-bm-times' }, [
      el('label', { className: 'rec-field rec-field-inline' }, [el('span', { text: 'From' }), from]),
      el('label', { className: 'rec-field rec-field-inline' }, [el('span', { text: 'To (optional)' }), to]),
    ]),
    el('label', { className: 'rec-field rec-bm-note-field' }, [el('span', { text: 'Note' }), note]),
    el('div', { className: 'rec-bm-actions' }, [save, cancel, status]),
  ]);
  let date = '';

  const say = (text, isError = false) => { status.textContent = text; status.classList.toggle('rec-status-error', isError); };

  function open(v) {
    date = v.date;
    from.value = v.from ?? '';
    to.value = v.to ?? '';
    note.value = v.note ?? '';
    say('');
    element.hidden = false;
    note.focus?.();
  }

  function close() { element.hidden = true; say(''); }

  element.addEventListener('submit', async (e) => {
    e.preventDefault();
    const times = bookmarkTimes(date, from.value, to.value);
    if (times.error) { say(times.error, true); return; }
    if (note.value.length > NOTE_MAX) { say(`Keep the note under ${NOTE_MAX} characters.`, true); return; }
    if (/[<>]/.test(note.value)) { say('Please leave out the < and > signs in the note.', true); return; }
    save.disabled = true;
    say('Saving…');
    try {
      await onSubmit({ start: times.start, end: times.end, note: note.value });
      close();
    } catch (err) {
      say(err.message, true);
    } finally {
      save.disabled = false;
    }
  });

  return Object.freeze({ element, open, close });
}
