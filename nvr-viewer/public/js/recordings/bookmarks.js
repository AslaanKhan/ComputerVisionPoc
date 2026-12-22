// Bookmarks: the marked moments of one recorder's cameras, newest first, each with its note.
// Play one, copy a link that opens it, change it or delete it. Part of the Recordings section
// (index.js); the marks on the timeline come from the same store (marks.js).
import { el } from '../dom.js';
import { bookmarkApi } from './bookmark-api.js';
import { createBookmarkForm } from './bookmark-form.js';
import { dateOf, longDate, parseClock, timeOfDay } from './clock.js';
import { recordingsShareUrl } from '../recordings-link.js';

const EMPTY = 'No bookmarks yet. On the Timeline, play a recording and press "Bookmark this moment" to mark it with a note.';

/** "Mon 21 Dec 2026, 10:15:00–10:20:00" for a bookmark. */
export function bookmarkWhen(b) {
  const start = parseClock(b.start);
  if (start === null) return '';
  const end = b.end ? parseClock(b.end) : null;
  return `${longDate(dateOf(start))}, ${timeOfDay(start)}${end ? `–${timeOfDay(end)}` : ''}`;
}

/** Copies text; when the browser does not allow it, says how to copy by hand. */
export async function copyText(text, clipboard = globalThis.navigator?.clipboard) {
  try {
    await clipboard.writeText(text);
    return { ok: true, message: 'Link copied. Paste it to share this moment.' };
  } catch {
    return { ok: false, message: `Copy this link: ${text}` };
  }
}

/**
 * @param {{ getContext: () => { nvrId: string, cameras: { cameraNo: number, name?: string }[] },
 *   onJump: (cameraNo: number, secs: number) => void, confirm: (opts: object) => Promise<boolean>,
 *   onChanged?: () => void, api?: typeof bookmarkApi, pageHref?: () => string }} deps
 * @returns {{ element: HTMLElement, load: () => Promise<void> }}
 */
export function createBookmarksPanel({
  getContext, onJump, confirm, onChanged = () => undefined, api = bookmarkApi, pageHref = () => globalThis.location?.href ?? '',
}) {
  const status = el('p', { className: 'rec-ev-status', attrs: { role: 'status' } });
  const list = el('ul', { className: 'rec-bm-list' });
  const element = el('section', { className: 'rec-bookmarks', attrs: { 'aria-label': 'Bookmarks' } }, [status, list]);
  let mine = 0;

  const cameraName = (n) => getContext().cameras.find((c) => c.cameraNo === n)?.name || `Camera ${n}`;
  const action = (text, label, onClick, extra = '') => el('button', {
    className: `rec-btn rec-btn-small${extra}`, text, attrs: { type: 'button', 'aria-label': `${text}: ${label}` }, on: { click: onClick },
  });

  async function copyLink(b) {
    const url = recordingsShareUrl(pageHref(), { nvrId: b.nvrId, cameraNo: b.cameraNo, at: b.start });
    status.textContent = url ? (await copyText(url)).message : 'This link could not be made.';
  }

  async function remove(b, label) {
    const yes = await confirm({ title: 'Delete this bookmark?', text: `${label}. The recording itself is not changed.`, confirmLabel: 'Delete', danger: true });
    if (!yes) return;
    try { await api.remove(b.id); onChanged(); await load(); } catch (err) { status.textContent = err.message; }
  }

  function edit(b, item) {
    const form = createBookmarkForm({
      submitLabel: 'Save changes',
      onSubmit: async (v) => { await api.update(b.id, v); onChanged(); await load(); },
      onCancel: () => { form.element.remove(); },
    });
    item.append(form.element);
    form.open({ date: b.start.slice(0, 10), from: b.start.slice(11), to: b.end ? b.end.slice(11) : '', note: b.note });
  }

  function row(b) {
    const label = `${cameraName(b.cameraNo)}, ${bookmarkWhen(b)}`;
    const item = el('li', { className: 'rec-bm-item' });
    item.append(
      el('div', { className: 'rec-bm-head' }, [
        el('span', { className: 'rec-ev-time', text: bookmarkWhen(b) }),
        el('span', { className: 'rec-ev-camera', text: cameraName(b.cameraNo) }),
        el('span', { className: 'rec-bm-buttons' }, [
          action('Play', label, () => onJump(b.cameraNo, parseClock(b.start)), ' rec-btn-play'),
          action('Copy link', label, () => copyLink(b)),
          action('Edit', label, () => edit(b, item)),
          action('Delete', label, () => remove(b, label)),
        ]),
      ]),
      el('p', { className: `rec-bm-text${b.note ? '' : ' rec-bm-text-empty'}`, text: b.note || 'No note.' }),
    );
    return item;
  }

  async function load() {
    const ticket = ++mine;
    const { nvrId } = getContext();
    list.replaceChildren();
    if (!nvrId) { status.textContent = 'Choose a recorder.'; return; }
    status.textContent = 'Loading bookmarks…';
    try {
      const bookmarks = (await api.list({ nvrId }))?.bookmarks ?? [];
      if (ticket !== mine) return;
      list.replaceChildren(...bookmarks.map(row));
      status.textContent = bookmarks.length ? `${bookmarks.length} bookmark${bookmarks.length === 1 ? '' : 's'} on this recorder.` : EMPTY;
    } catch (err) {
      if (ticket === mine) status.textContent = err.message;
    }
  }

  return Object.freeze({ element, load });
}
