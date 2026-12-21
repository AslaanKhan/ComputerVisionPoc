/**
 * "Show QR": a small window with a QR code that opens a recorder, a camera or a saved view on a
 * phone, the link itself and Copy link. The link holds ids only (deep-link.js): the phone still
 * needs this app's login. On a page opened at localhost it explains that a phone cannot open that,
 * and offers this computer's network addresses when the server reports some.
 */
import { api } from './api.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { phoneAdvice, shareUrl } from './deep-link.js';
import { qrSvg } from './qr-draw.js';
import { focusBack, oneAtATime, uniqueId } from './dialog-helpers.js';
import { isLoopbackHost } from './loopback.js';

/** One Show QR window at a time: a second press while one is opening is ignored. */
const gate = oneAtATime();
const NO_LOGIN_NOTE = "This network address has no login in front of it: use it only on a network you trust.";

/** Asks the server for this computer's network addresses (only needed on a localhost page). */
async function lanLinks() {
  try {
    const status = await api.status();
    return Array.isArray(status?.phoneLinks) ? status.phoneLinks : [];
  } catch {
    return [];
  }
}

/** Copies text; falls back to selecting it in the box when the clipboard is not allowed. */
async function copyText(text, input) {
  try {
    await navigator.clipboard.writeText(text);
    return 'Link copied.';
  } catch {
    input.focus();
    input.select();
    return document.execCommand?.('copy') ? 'Link copied.' : 'Press Ctrl+C (or long-press on a phone) to copy the selected link.';
  }
}

function buildDialog(title) {
  const titleId = uniqueId('qr-share-title');
  const inputId = uniqueId('qr-share-link');
  const ui = {
    figure: el('figure', { className: 'qr-share-figure' }),
    advice: el('p', { className: 'qr-share-note' }),
    bases: el('div', { className: 'qr-share-bases', attrs: { role: 'group', 'aria-label': 'Addresses a phone can open' } }),
    lanNote: el('p', { className: 'qr-share-note', text: NO_LOGIN_NOTE }),
    input: el('input', { className: 'qr-share-input', attrs: { id: inputId, readonly: '', 'aria-label': 'Link', spellcheck: 'false' } }),
    copy: el('button', { className: 'btn', attrs: { type: 'button' } }, [icon('copy', { size: 14 }), 'Copy link']),
    status: el('p', { className: 'qr-share-status', attrs: { role: 'status', 'aria-live': 'polite' } }),
    close: el('button', { className: 'btn btn-primary', text: 'Close', attrs: { type: 'button' } }),
    x: el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close' } }, [icon('x')]),
  };
  ui.dialog = el('dialog', { className: 'qr-share-dialog', attrs: { 'aria-labelledby': titleId } }, [
    el('div', { className: 'dialog-body' }, [
      el('div', { className: 'dialog-head' }, [el('h2', { text: title, attrs: { id: titleId } }), ui.x]),
      ui.figure, ui.advice, ui.bases, ui.lanNote,
      el('div', { className: 'field' }, [
        el('label', { text: 'Link', attrs: { for: inputId } }),
        el('div', { className: 'qr-share-link' }, [ui.input, ui.copy]),
      ]),
      ui.status,
      el('div', { className: 'dialog-actions' }, [ui.close]),
    ]),
  ]);
  return ui;
}

/**
 * Opens the window.
 * @param {{ target: import('./deep-link.js').DeepLink, name: string, returnFocus?: HTMLElement|null }} opts
 *   name: what the link opens, e.g. the camera's name
 */
export function openPhoneLink(opts) {
  return gate(() => openWindow(opts));
}

async function openWindow({ target, name, returnFocus = null }) {
  const opener = returnFocus ?? document.activeElement;
  const ui = buildDialog(`Open “${name}” on a phone`);
  let link = '';

  function show(base, isLan) {
    link = shareUrl(base, target);
    ui.input.value = link;
    ui.status.textContent = '';
    ui.lanNote.hidden = !isLan;
    ui.figure.hidden = !link;
    if (!link) return;
    try {
      ui.figure.replaceChildren(
        qrSvg(link, { label: `QR code that opens ${name} on a phone` }),
        el('figcaption', { text: "Point the phone's camera at the code." }),
      );
    } catch (err) {
      ui.figure.hidden = true;
      ui.status.textContent = `The QR code could not be drawn: ${err.message} Copy the link instead.`;
    }
    ui.bases.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.base === base)));
  }

  ui.copy.addEventListener('click', async () => { if (link) ui.status.textContent = await copyText(link, ui.input); });
  [ui.close, ui.x].forEach((b) => b.addEventListener('click', () => ui.dialog.close()));
  ui.dialog.addEventListener('close', () => {
    ui.dialog.remove();
    focusBack(opener); // a redrawn list: the same button, found by its data-key
  });

  const advice = phoneAdvice(location.href, isLoopbackHost(location.hostname) ? await lanLinks() : []);
  ui.advice.textContent = advice.text;
  ui.advice.classList.toggle('is-warning', advice.kind === 'loopback');
  ui.bases.hidden = advice.kind !== 'loopback' || !advice.bases.length;
  ui.bases.replaceChildren(...(advice.kind === 'loopback' ? advice.bases : []).map((base) => el('button', {
    className: 'btn btn-sm mono', text: new URL(base).host, attrs: { type: 'button', 'data-base': base, 'aria-pressed': 'false' },
    on: { click: () => show(base, true) },
  })));
  if (advice.kind === 'ok') show(advice.bases[0], false);
  else if (advice.bases.length) show(advice.bases[0], true);
  else { show(location.href, false); ui.figure.hidden = true; } // the link still works on this computer
  document.body.append(ui.dialog);
  ui.dialog.showModal();
  ui.copy.focus();
}
