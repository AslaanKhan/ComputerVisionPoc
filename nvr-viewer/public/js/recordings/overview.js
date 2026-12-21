// "All cameras": one small day bar per camera, filled in a few cameras at a time (each
// camera is a separate search on the recorder, which can take a second or two each).
import { el } from '../dom.js';
import { createTimeline, hourScale } from './timeline.js';

/** Cameras searched per request, so rows appear as they are found. */
export const BATCH_SIZE = 4;

/** @template T @param {T[]} items @param {number} size @returns {T[][]} */
export function inBatches(items, size = BATCH_SIZE) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));
}

/**
 * @param {{ cameras: { cameraNo: number, name: string }[], dayStart: number,
 *   search: (cameraNos: number[]) => Promise<{ cameras: { cameraNo: number, segments: object[] }[] }>,
 *   onPick: (cameraNo: number, secs: number, spans: { start: number, end: number }[]) => void,
 *   onProgress: (done: number, total: number) => void,
 *   previewFor?: ((cameraNo: number) => (secs: number) => Promise<{ url: string, at: number }|null>)|null }} options
 *   previewFor: hover pictures per camera row, when the server keeps them
 * @returns {{ element: HTMLElement, load: () => Promise<void>, cancel: () => void }}
 */
export function createOverview({ cameras, dayStart, search, onPick, onProgress, previewFor = null }) {
  let cancelled = false;
  const rows = new Map();
  const scale = el('div', { className: 'rec-row rec-row-scale', attrs: { 'aria-hidden': 'true' } }, [el('div'), hourScale(), el('div')]);
  const list = el('div', { className: 'rec-overview', attrs: { role: 'list' } }, cameras.map((c) => {
    const timeline = createTimeline({
      compact: true,
      label: `Recordings of ${c.name || `camera ${c.cameraNo}`}`,
      onPick: (secs) => onPick(c.cameraNo, secs, timeline.spans()),
    });
    if (previewFor) timeline.setPreview(previewFor(c.cameraNo));
    const state = el('span', { className: 'rec-row-state', text: 'Waiting…' });
    rows.set(c.cameraNo, { timeline, state });
    return el('div', { className: 'rec-row', attrs: { role: 'listitem' } }, [
      el('div', { className: 'rec-row-name', text: c.name || `Camera ${c.cameraNo}`, attrs: { title: c.name || '' } }),
      timeline.element,
      state,
    ]);
  }));

  async function load() {
    const batches = inBatches(cameras.map((c) => c.cameraNo));
    let done = 0;
    for (const batch of batches) {
      if (cancelled) return;
      batch.forEach((no) => { rows.get(no).state.textContent = 'Searching…'; });
      try {
        const found = await search(batch);
        if (cancelled) return;
        found.cameras.forEach((c) => {
          const row = rows.get(c.cameraNo);
          row?.timeline.setDay(dayStart, c.segments);
          if (row) row.state.textContent = c.segments.length ? '' : 'Nothing recorded';
        });
      } catch (err) {
        if (cancelled) return;
        batch.forEach((no) => { rows.get(no).state.textContent = "Couldn't search"; rows.get(no).state.title = err.message; });
      }
      done += batch.length;
      onProgress(done, cameras.length);
    }
  }

  const element = el('div', { className: 'rec-overview-wrap' }, [scale, list]);
  return { element, load, cancel: () => { cancelled = true; } };
}
