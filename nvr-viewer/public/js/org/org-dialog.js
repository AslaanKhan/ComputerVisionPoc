/**
 * Dialogs of the org pages: a form that stays open until its request works (the error shows in
 * it), and the link box an admin copies an invitation or reset link from while there is no email
 * service. Same look as the app's other dialogs (ui-kit.js), with focus going back to the opener.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { focusBack, uniqueId } from '../dialog-helpers.js';
import { messageLine, setBusy } from '../auth/form-kit.js';
import { clearIssues, showIssues } from '../form-issues.js';

const COPIED_MS = 2000;

/** The dialog frame: title, close button, body, actions. */
function frame({ title, body, actions, onSubmit, className = '' }) {
  const titleId = uniqueId('org-dialog-title');
  const dialog = el('dialog', { className: `confirm-dialog org-dialog ${className}`.trim(), attrs: { 'aria-labelledby': titleId } });
  const form = el('form', { className: 'dialog-body', attrs: { novalidate: '' } }, [
    el('div', { className: 'dialog-head' }, [
      el('h2', { text: title, attrs: { id: titleId } }),
      el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close' }, on: { click: () => dialog.close('') } }, [icon('x')]),
    ]),
    ...body,
    el('div', { className: 'dialog-actions' }, actions(dialog)),
  ]);
  form.addEventListener('submit', (e) => { e.preventDefault(); onSubmit?.(dialog); });
  dialog.append(form);
  return dialog;
}

function show(dialog, resolve, valueOf) {
  const opener = document.activeElement;
  dialog.addEventListener('close', () => { dialog.remove(); focusBack(opener); resolve(valueOf()); });
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * A form in a dialog. `submit` sends it: its answer closes the dialog and is returned; an error's
 * message shows in the dialog, which stays open. Cancel returns null.
 * @param {{ title: string, intro?: string, fields: Node[], submitLabel: string, busyText?: string,
 *   submit: () => Promise<any>, danger?: boolean, className?: string }} opts
 * @returns {Promise<any|null>}
 */
export function formDialog({ title, intro, fields, submitLabel, busyText, submit, danger = false, className }) {
  return new Promise((resolve) => {
    const message = messageLine();
    const send = el('button', { className: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, text: submitLabel, attrs: { type: 'submit' } });
    let result = null;
    let running = false;
    const dialog = frame({
      title, className,
      body: [intro ? el('p', { className: 'confirm-text', text: intro }) : null, ...fields, message.node],
      actions: (d) => [el('button', { className: 'btn btn-quiet', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => d.close('') } }), send],
      onSubmit: async (d) => {
        if (running) return;
        running = true;
        setBusy(send, true, busyText);
        message.clear();
        clearIssues(d);
        try {
          result = await submit();
          d.close('ok');
        } catch (err) {
          showIssues(d, err);
          message.error(err?.message || 'That didn\'t work. Try again.');
        } finally {
          running = false;
          setBusy(send, false);
        }
      },
    });
    show(dialog, resolve, () => result);
    dialog.querySelector('input, select')?.focus();
  });
}

/** Copies text; true when it worked. @param {string} text */
async function copyText(text, input) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    input.select?.(); // the person can still press Ctrl+C
    return false;
  }
}

/**
 * A read-only link with a Copy button.
 * @param {string} link @param {string} label
 * @returns {HTMLElement}
 */
export function linkBox(link, label) {
  const id = uniqueId('org-link');
  const input = el('input', { className: 'org-link-input mono', attrs: { id, readonly: '', value: link, spellcheck: 'false' } });
  input.value = link;
  const status = el('span', { className: 'org-link-status', attrs: { role: 'status', 'aria-live': 'polite' } });
  const copy = el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: {
    click: async () => {
      const copied = await copyText(link, input);
      status.textContent = copied ? 'Copied.' : 'Select the link and copy it.';
      if (copied) setTimeout(() => { status.textContent = ''; }, COPIED_MS);
    },
  } }, [icon('copy', { size: 14 }), el('span', { text: 'Copy' })]);
  input.addEventListener('focus', () => input.select?.());
  return el('div', { className: 'field org-link' }, [
    el('label', { text: label, attrs: { for: id } }),
    el('div', { className: 'org-link-row' }, [input, copy]),
    status,
  ]);
}

/**
 * Says what happened to an invitation or reset link; shows the link to copy when there is one.
 * @param {{ title: string, text: string, link?: string, linkLabel?: string }} opts
 * @returns {Promise<void>}
 */
export function linkDialog({ title, text, link, linkLabel = 'Link' }) {
  return new Promise((resolve) => {
    const dialog = frame({
      title,
      body: [el('p', { className: 'confirm-text', text }), link ? linkBox(link, linkLabel) : null],
      actions: () => [el('button', { className: 'btn btn-primary', text: 'Done', attrs: { type: 'submit' } })],
      onSubmit: (d) => d.close('ok'),
    });
    show(dialog, resolve, () => undefined);
    (dialog.querySelector('.org-link button') ?? dialog.querySelector('button[type=submit]'))?.focus();
  });
}

/** Something to read, with one Close button. @param {{ title: string, body: Node[], className?: string }} opts @returns {Promise<void>} */
export function readDialog({ title, body, className }) {
  return new Promise((resolve) => {
    const dialog = frame({
      title, className, body,
      actions: () => [el('button', { className: 'btn btn-primary', text: 'Close', attrs: { type: 'submit' } })],
      onSubmit: (d) => d.close('ok'),
    });
    show(dialog, resolve, () => undefined);
    dialog.querySelector('button[type=submit]')?.focus();
  });
}
