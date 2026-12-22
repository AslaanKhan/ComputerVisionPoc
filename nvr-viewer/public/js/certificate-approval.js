// The "Certificate" part of a CP Plus recorder at another site (Auto Connect). The server only
// signs in to a recorder whose certificate the admin approved here (src/web/certificate-routes.js):
// each certificate that dialled in under the recorder's ID waits with the address it came from,
// and the admin approves the one that is really theirs, or forgets the approved one when the
// recorder was replaced or reset.
import { el, facts } from './dom.js';
import { api } from './api.js';
import { timeOfDay } from './format.js';
import { confirmDialog } from './ui-kit.js';

/** How long a fetched answer is reused: the drawer re-renders often. */
const CACHE_MS = 10_000;
/** recorder id -> { at, view } */
const cache = new Map();

/** A recorder that reaches the server over Auto Connect (same rule as the server). */
export const showsCertificate = (nvr) => Boolean(nvr && !nvr.host && nvr.registrationId
  && (nvr.vendor === 'cpplus' || nvr.vendor === 'auto'));

/** "a1b2…" -> "A1:B2:…", the way certificate viewers show a SHA-256 fingerprint. */
export const formatFingerprint = (hex) => String(hex ?? '').toUpperCase().match(/../g)?.join(':') ?? '';

/** The first 8 bytes, enough to tell certificates apart at a glance. */
export const shortFingerprint = (hex) => `${formatFingerprint(String(hex ?? '').slice(0, 16))}…`;

/**
 * What to show, from the server's answer.
 * @param {{ approved: string, waiting: { fingerprint: string, ip: string, lastSeenAt: number, attempts: number }[] }|null} view
 * @returns {{ kind: 'loading'|'approved'|'none'|'waiting', approved?: string, waiting?: object[], conflict?: boolean }}
 */
export function certificateModel(view) {
  if (!view) return { kind: 'loading' };
  if (view.approved) return { kind: 'approved', approved: view.approved };
  const waiting = [...(view.waiting ?? [])].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  if (waiting.length === 0) return { kind: 'none' };
  return { kind: 'waiting', waiting, conflict: waiting.length > 1 };
}

const label = (text) => el('div', { className: 'group-label', text });
const mono = (text) => el('span', { className: 'mono', text });
const note = (text, tone = '') => el('p', { className: tone ? `muted ${tone}` : 'muted', text });

/**
 * The block for the recorder drawer, or null when the recorder has no certificate to approve.
 * It fills itself in when the server answers.
 * @param {object} nvr  the saved public recorder
 * @param {{ onChanged?: () => void, client?: Pick<typeof api, 'certificate'|'approveCertificate'|'forgetCertificate'>,
 *   ask?: typeof confirmDialog, now?: () => number }} [opts]
 * @returns {HTMLElement|null}
 */
export function certificateBlock(nvr, { onChanged = () => {}, client = api, ask = confirmDialog, now = Date.now } = {}) {
  if (!showsCertificate(nvr)) return null;
  const box = el('div', { className: 'certificate-block', attrs: { 'aria-live': 'polite' } });

  const draw = (view, error = '') => {
    const model = certificateModel(view);
    // A recorder saved without a brand may be a Hikvision one (ISUP, no certificate): say nothing
    // about certificates until a CP Plus has actually dialled in under its ID.
    const quiet = nvr.vendor === 'auto' && !error && (model.kind === 'none' || model.kind === 'loading');
    box.hidden = quiet;
    box.replaceChildren(...(quiet ? [] : [label('Certificate'), ...renderModel(model, error)]));
  };

  const load = async (force = false) => {
    const hit = cache.get(nvr.id);
    if (hit && !force && now() - hit.at < CACHE_MS) { draw(hit.view); return; }
    if (!hit) draw(null);
    try {
      const view = await client.certificate(nvr.id);
      cache.set(nvr.id, { at: now(), view });
      draw(view);
    } catch (err) {
      draw(hit?.view ?? null, err.message);
    }
  };

  const act = async (task) => {
    box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const view = await task();
      cache.set(nvr.id, { at: now(), view });
      draw(view);
      onChanged();
    } catch (err) {
      draw(cache.get(nvr.id)?.view ?? null, err.message);
    }
  };

  const approve = (fingerprint) => act(() => client.approveCertificate(nvr.id, fingerprint));
  const forget = async () => {
    const yes = await ask({
      title: 'Forget this certificate?',
      text: `The recorder is signed out now. When it dials in again, its certificate waits here for you to approve it. `
        + 'Do this only when the recorder was replaced or reset.',
      confirmLabel: 'Forget certificate', danger: true,
    });
    if (yes) await act(() => client.forgetCertificate(nvr.id));
  };

  function renderModel(model, error) {
    const errorLine = error ? [note(error, 'certificate-error')] : [];
    if (model.kind === 'loading') return [note(error ? '' : 'Checking…'), ...errorLine];
    if (model.kind === 'approved') {
      return [
        facts([['Status', 'Approved'], ['Fingerprint', mono(shortFingerprint(model.approved))]]),
        el('div', { className: 'actions' }, [
          el('button', { className: 'btn btn-sm', text: 'Forget certificate…', attrs: { type: 'button' }, on: { click: forget } }),
        ]),
        ...errorLine,
      ];
    }
    if (model.kind === 'none') {
      return [
        note(`Waiting for the recorder to dial in as “${nvr.registrationId}”. When it does, its certificate shows here `
          + 'for you to approve. Until then the recorder gets no access.'),
        el('div', { className: 'actions' }, [
          el('button', { className: 'btn btn-sm', text: 'Check again', attrs: { type: 'button' }, on: { click: () => load(true) } }),
        ]),
        ...errorLine,
      ];
    }
    return [
      el('p', {}, [el('strong', { text: 'Waiting for your approval. ' }),
        el('span', { text: `A recorder dialled in as “${nvr.registrationId}”. It gets no access until you approve its certificate.` })]),
      model.conflict
        ? note('Different certificates tried this Recorder ID. Approve only the one that comes from your site’s internet '
          + 'address, or whose fingerprint your installer read on the recorder.', 'certificate-warning')
        : note('Check that the address below is your site’s internet address before you approve.'),
      ...model.waiting.map((w) => el('div', { className: 'certificate-candidate' }, [
        facts([
          ['From', mono(w.ip)],
          ['Last tried', w.lastSeenAt ? timeOfDay(w.lastSeenAt) : ''],
          ['Tries', String(w.attempts ?? 1)],
          ['Fingerprint (SHA-256)', mono(formatFingerprint(w.fingerprint))],
        ]),
        el('div', { className: 'actions' }, [
          el('button', {
            className: 'btn btn-sm btn-primary', text: 'Approve', attrs: { type: 'button' }, on: { click: () => approve(w.fingerprint) },
          }),
        ]),
      ])),
      ...errorLine,
    ];
  }

  load();
  return box;
}
