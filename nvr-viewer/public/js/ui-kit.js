import { el } from './dom.js';
import { icon } from './icons.js';
import { focusBack } from './dialog-helpers.js';
import { caps } from './caps.js';

/**
 * @typedef {{ label: string, icon?: string, figure?: Node, onSelect?: () => void, disabled?: boolean,
 *   reason?: string, danger?: boolean, checked?: boolean, perm?: string, cap?: string, nvrId?: string,
 *   cameraNo?: number }} MenuItem
 *   figure: a small picture shown in place of the icon (the Layout menu draws each layout).
 *   perm / cap: the item shows only when the person holds that permission (on nvrId / cameraNo)
 *   and the org has that feature (caps.js); with sign-in off everything shows.
 */

/** Leaves out items the person may not use, and separators left at an end or doubled. */
export function allowedItems(items, can = caps) {
  const kept = items.filter((item) => !item || typeof item !== 'object' || ((!item.perm || can.can(item.perm, { nvrId: item.nvrId, cameraNo: item.cameraNo }))
    && (!item.cap || can.feature(item.cap))));
  return kept.filter((item, i) => item !== 'separator' || (i > 0 && i < kept.length - 1 && kept[i - 1] !== 'separator'));
}

const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;
let closeOpenMenu = null;

/** Keeps a fixed-position box inside the window, under (or above) its anchor. */
function placeMenu(menu, anchor) {
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const below = a.bottom + MENU_GAP;
  const top = below + m.height > window.innerHeight - VIEWPORT_MARGIN ? Math.max(VIEWPORT_MARGIN, a.top - MENU_GAP - m.height) : below;
  const left = Math.min(Math.max(VIEWPORT_MARGIN, a.right - m.width), window.innerWidth - m.width - VIEWPORT_MARGIN);
  menu.style.top = `${Math.round(top)}px`;
  menu.style.left = `${Math.round(Math.max(VIEWPORT_MARGIN, left))}px`;
}

function menuButton(item, close) {
  const disabled = Boolean(item.disabled);
  return el('button', {
    className: `menu-item${item.danger ? ' danger' : ''}${item.checked ? ' checked' : ''}${item.figure ? ' has-figure' : ''}`,
    attrs: {
      type: 'button', role: item.checked === undefined ? 'menuitem' : 'menuitemradio',
      'aria-checked': item.checked === undefined ? undefined : String(item.checked),
      'aria-disabled': disabled ? 'true' : undefined, tabindex: '-1',
    },
    on: {
      click: (e) => {
        e.stopPropagation();
        if (disabled) return;
        close();
        item.onSelect?.();
      },
    },
  }, [
    item.figure ?? (item.icon ? icon(item.icon, { size: 15 }) : el('span', { className: 'menu-icon-gap' })),
    el('span', { className: 'menu-text' }, [
      el('span', { text: item.label }),
      item.reason ? el('small', { text: item.reason }) : null,
    ]),
  ]);
}

/** Arrow keys, Home/End move between items; Escape and Tab close. */
function menuKeys(menu, close) {
  return (e) => {
    const items = [...menu.querySelectorAll('.menu-item')];
    const at = items.indexOf(document.activeElement);
    const move = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
    if (move !== undefined) {
      e.preventDefault();
      items[(move + items.length) % items.length]?.focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      close(true);
    }
  };
}

/**
 * Opens a small menu under a button. Only one menu is open at a time.
 * @param {HTMLElement} anchor  the button that opened it (gets focus back on close)
 * @param {(MenuItem|'separator'|{ heading: string })[]} items
 * @param {{ label?: string }} [opts]
 */
export function openMenu(anchor, items, { label } = {}) {
  closeOpenMenu?.(false);
  const menu = el('div', { className: 'menu', attrs: { role: 'menu', 'aria-label': label } });
  const onOutside = (e) => { if (!menu.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) close(false); };
  const onViewport = () => close(false);
  function close(returnFocus = true) {
    if (closeOpenMenu !== close) return;
    closeOpenMenu = null;
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onViewport);
    window.removeEventListener('blur', onViewport);
    if (!returnFocus) return;
    // The list may have been redrawn while the menu was open: find the same button again.
    focusBack(anchor);
  }
  menu.append(...allowedItems(items).map((item) => {
    if (item === 'separator') return el('div', { className: 'menu-sep', attrs: { role: 'separator' } });
    if (item.heading) return el('div', { className: 'menu-heading', text: item.heading });
    return menuButton(item, close);
  }));
  menu.addEventListener('keydown', menuKeys(menu, close));
  document.body.append(menu);
  placeMenu(menu, anchor);
  anchor.setAttribute('aria-expanded', 'true');
  closeOpenMenu = close;
  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('resize', onViewport);
  window.addEventListener('blur', onViewport);
  (menu.querySelector('.menu-item.checked') ?? menu.querySelector('.menu-item:not([aria-disabled])'))?.focus();
}

/** Toggles a menu: a second click on the same button closes it. */
export function toggleMenu(anchor, items, opts) {
  if (anchor.getAttribute('aria-expanded') === 'true') { closeOpenMenu?.(true); return; }
  openMenu(anchor, items, opts);
}

/** Builds a modal dialog in the app's dialog style and resolves when it closes. */
function modal({ title, children, actions, onReturn, className = 'confirm-dialog' }) {
  return new Promise((resolve) => {
    const titleId = `modal-${Date.now().toString(36)}`;
    const dialog = el('dialog', { className, attrs: { 'aria-labelledby': titleId } });
    const form = el('form', { className: 'dialog-body', attrs: { method: 'dialog', novalidate: '' } }, [
      el('div', { className: 'dialog-head' }, [
        el('h2', { text: title, attrs: { id: titleId } }),
        el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close' }, on: { click: () => dialog.close('') } }, [icon('x')]),
      ]),
      ...children,
      el('div', { className: 'dialog-actions' }, actions(dialog)),
    ]);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = onReturn();
      if (value !== undefined) dialog.close(value);
    });
    dialog.append(form);
    dialog.addEventListener('close', () => { resolve(dialog.returnValue); dialog.remove(); });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/**
 * In-app confirmation (instead of window.confirm).
 * @param {{ title: string, text: string, confirmLabel: string, danger?: boolean }} opts
 * @returns {Promise<boolean>}
 */
export async function confirmDialog({ title, text, confirmLabel, danger = false }) {
  const result = await modal({
    title,
    children: [el('p', { className: 'confirm-text', text })],
    actions: (dialog) => [
      // A destructive choice starts on Cancel, so Enter never removes anything by accident.
      el('button', { className: 'btn btn-quiet', text: 'Cancel', attrs: { type: 'button', autofocus: danger ? '' : undefined }, on: { click: () => dialog.close('') } }),
      el('button', { className: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, text: confirmLabel, attrs: { type: 'submit', autofocus: danger ? undefined : '' } }),
    ],
    onReturn: () => 'yes',
  });
  return result === 'yes';
}

/**
 * In-app message with one OK button (instead of window.alert).
 * @param {{ title: string, text: string }} opts @returns {Promise<void>}
 */
export async function noticeDialog({ title, text }) {
  await modal({
    title,
    children: [el('p', { className: 'confirm-text', text })],
    actions: () => [el('button', { className: 'btn btn-primary', text: 'OK', attrs: { type: 'submit', autofocus: '' } })],
    onReturn: () => 'ok',
  });
}

/**
 * A wider read-only window with a Close button; `body` may keep filling in while it is open.
 * @param {{ title: string, body: HTMLElement }} opts @returns {Promise<void>}
 */
export async function contentDialog({ title, body }) {
  await modal({
    title,
    className: 'confirm-dialog content-dialog',
    children: [body],
    actions: () => [el('button', { className: 'btn btn-primary', text: 'Close', attrs: { type: 'submit' } })],
    onReturn: () => 'ok',
  });
}

/**
 * Asks for one short text (e.g. a view name).
 * @param {{ title: string, label: string, value?: string, confirmLabel: string, hint?: string, maxLength?: number }} opts
 * @returns {Promise<string|null>} the trimmed text, or null when cancelled
 */
export async function promptDialog({ title, label, value = '', confirmLabel, hint, maxLength = 40 }) {
  const input = el('input', { attrs: { id: 'prompt-input', maxlength: String(maxLength), autocomplete: 'off', required: '', autofocus: '' } });
  input.value = value;
  const error = el('small', { className: 'field-error', attrs: { 'aria-live': 'polite' } });
  const result = await modal({
    title,
    children: [el('div', { className: 'field' }, [
      el('label', { text: label, attrs: { for: 'prompt-input' } }), input, hint ? el('small', { text: hint }) : null, error,
    ])],
    actions: (dialog) => [
      el('button', { className: 'btn btn-quiet', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => dialog.close('') } }),
      el('button', { className: 'btn btn-primary', text: confirmLabel, attrs: { type: 'submit' } }),
    ],
    onReturn: () => {
      const text = input.value.trim();
      if (text) return `ok:${text}`;
      error.textContent = 'Type a name first.';
      input.focus();
      return undefined;
    },
  });
  return result.startsWith('ok:') ? result.slice(3) : null;
}
