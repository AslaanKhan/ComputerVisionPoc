// Evidence packs, under Saved videos: one zip to hand to the police or an insurer, made from a
// saved recording. It holds the video, its SHA-256 fingerprint, an export certificate and, when
// asked, a copy with the camera, times and who exported it written on the picture.
import { el } from '../dom.js';
import { bytes } from '../format.js';
import { evidenceApi } from './bookmark-api.js';
import { guestLinks as defaultGuestLinks, LINK_MADE } from '../share/item-link.js';

const POLL_MS = 3000;
const BY_MAX = 80;
const STEP_TEXT = Object.freeze({ checking: 'Fingerprinting the video…', watermarking: 'Writing the watermark on the picture…', packing: 'Packing…' });
const NO_WATERMARK = 'A watermark is not available on this server.';

/** What a pack is doing, in plain words. @param {{ state: string, step?: string, size?: number, error?: string }} p */
export function packStateText(p) {
  if (p.state === 'waiting') return 'Waiting for the pack before it…';
  if (p.state === 'building') return STEP_TEXT[p.step] ?? 'Making the pack…';
  if (p.state === 'failed') return p.error || 'Not made.';
  return p.size ? `Ready, ${bytes(p.size)}` : 'Ready';
}

/** "Camera 3, recorded from 2026-12-21 10:00:00, with watermark" for a pack. */
export function packLabel(p, recorderName = () => '') {
  const s = p.stamp ?? '';
  const when = /^\d{8}T\d{6}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}` : '';
  const where = recorderName(p.nvrId);
  return `${where ? `${where} · ` : ''}Camera ${p.cameraNo}${when ? `, recorded from ${when}` : ''}${p.watermark ? ', with watermark' : ''}`;
}

/**
 * @param {{ confirm: (opts: object) => Promise<boolean>, cameraName: (nvrId: string, cameraNo: number) => string,
 *   recorderName: (nvrId: string) => string, api?: typeof evidenceApi, guestLinks?: { can: Function, open: Function } }} deps
 *   guestLinks: "Guest link…" for a ready pack (share/item-link.js; signed in only)
 */
export function createEvidencePanel({ confirm, cameraName, recorderName, api = evidenceApi, guestLinks = defaultGuestLinks }) {
  const target = el('p', { className: 'rec-ev-form-title' });
  const by = el('input', { className: 'rec-date rec-ev-by', attrs: { type: 'text', maxlength: String(BY_MAX), autocomplete: 'name', placeholder: 'Your name' } });
  const watermark = el('input', { attrs: { type: 'checkbox' } });
  const watermarkHint = el('span', { className: 'rec-ev-hint', text: 'Takes longer: the video is made again with the text on it. The original is included unchanged.' });
  const note = el('span', { className: 'rec-export-note', attrs: { role: 'status' } });
  const make = el('button', { className: 'rec-btn rec-btn-main', text: 'Make evidence pack', attrs: { type: 'submit' } });
  const form = el('form', { className: 'rec-ev-form', attrs: { hidden: '', novalidate: '', 'aria-label': 'Evidence pack' } }, [
    target,
    el('label', { className: 'rec-field rec-field-inline' }, [el('span', { text: 'Exported by' }), by]),
    el('label', { className: 'rec-ev-check' }, [watermark, el('span', { text: 'Add a visible watermark (camera, recorder, times, who exported it)' })]),
    watermarkHint,
    el('div', { className: 'rec-bm-actions' }, [make, el('button', { className: 'rec-btn', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => close() } }), note]),
  ]);
  const list = el('ul', { className: 'rec-saved-list' });
  const listNote = el('p', { className: 'rec-export-note', attrs: { role: 'status' } }); // outside the form, which is often closed
  const heading = el('h3', { className: 'rec-saved-title', text: 'Evidence packs' });
  const intro = el('p', { className: 'rec-saved-empty', text: 'Each pack is one zip file: the video, its SHA-256 fingerprint and an export certificate (who exported what, and when).' });
  const element = el('section', { className: 'rec-evidence', attrs: { hidden: '' } }, [heading, intro, form, list, listNote]);
  let clip = null;
  let poll = null;
  let alive = true;
  let watermarkReady = false;

  const say = (text, isError = false) => { note.textContent = text; note.classList.toggle('rec-status-error', isError); };

  function close() { form.hidden = true; clip = null; say(''); }

  /** Opens the form for a saved recording. @param {{ id: string, nvrId: string, source: number, meta?: object }} c @param {string} label */
  function openFor(c, label) {
    clip = c;
    target.textContent = `From: ${label}`;
    watermark.checked = false;
    watermark.disabled = !watermarkReady;
    watermarkHint.textContent = watermarkReady ? 'Takes longer: the video is made again with the text on it. The original is included unchanged.' : NO_WATERMARK;
    say('');
    form.hidden = false;
    element.hidden = false;
    by.focus?.();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!clip) return;
    if (/[<>]/.test(by.value)) { say('Please leave out the < and > signs.', true); return; }
    make.disabled = true;
    say('Starting…');
    try {
      const cameraNo = clip.meta?.cameraNo ?? clip.source;
      await api.create(clip.id, { watermark: watermark.checked, exportedBy: by.value.trim(), cameraName: cameraName(clip.nvrId, cameraNo).slice(0, 63) });
      close();
      await refresh();
    } catch (err) {
      say(err.message, true);
    } finally {
      make.disabled = false;
    }
  });

  const action = (text, label, onClick) => el('button', {
    className: 'rec-btn rec-btn-small', text, attrs: { type: 'button', 'aria-label': `${text}: ${label}` }, on: { click: onClick },
  });

  function download(p) {
    const link = el('a', { attrs: { href: api.fileUrl(p.id), download: '' } });
    document.body.append(link);
    link.click();
    link.remove();
  }

  async function remove(p, label) {
    if (!(await confirm({ title: 'Delete this evidence pack?', text: `${label}. The saved video stays.`, confirmLabel: 'Delete', danger: true }))) return;
    try { await api.remove(p.id); await refresh(); } catch (err) { say(err.message, true); }
  }

  async function share(p, label) {
    try {
      listNote.classList.remove('rec-status-error');
      listNote.textContent = '';
      if (await guestLinks.open({ kind: 'evidence', id: p.id, label })) listNote.textContent = LINK_MADE;
    } catch (err) {
      listNote.textContent = err.message;
      listNote.classList.add('rec-status-error');
    }
  }

  function row(p) {
    const label = packLabel(p, recorderName);
    const canShare = p.state === 'done' && guestLinks.can('evidence', { nvrId: p.nvrId, cameraNo: p.cameraNo });
    const busy = p.state === 'waiting' || p.state === 'building';
    return el('li', { className: `rec-saved-item rec-saved-${p.state === 'failed' ? 'failed' : 'done'}` }, [
      el('span', { className: 'rec-saved-name', text: label }),
      el('span', { className: 'rec-saved-state', text: packStateText(p) }),
      p.state === 'done' ? action('Download', label, () => download(p)) : null,
      canShare ? action('Guest link…', label, () => share(p, label)) : null,
      busy ? null : action('Delete', label, () => remove(p, label)),
    ]);
  }

  async function refresh() {
    clearTimeout(poll);
    try {
      const data = await api.list();
      if (!alive) return;
      watermarkReady = data.watermark === true;
      const packs = Array.isArray(data.packs) ? data.packs : [];
      list.replaceChildren(...packs.map(row));
      element.hidden = !data.available || (form.hidden && !packs.length);
      const busy = packs.some((p) => p.state === 'waiting' || p.state === 'building');
      poll = busy && alive ? setTimeout(refresh, POLL_MS) : null;
    } catch (err) {
      say(err.message, true);
    }
  }

  function destroy() { alive = false; clearTimeout(poll); }

  return Object.freeze({ element, openFor, refresh, destroy });
}
