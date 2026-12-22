/**
 * Small building blocks shared by the sign-in pages, the re-auth dialog and the account page:
 * labelled fields with the right autocomplete, a message line screen readers hear, a busy
 * button, a password field with Show, and the strength meter. No inline styles or scripts.
 */
import { el } from '../dom.js';
import { clearIssues } from '../form-issues.js';
import { uniqueId } from '../dialog-helpers.js';
import { newPasswordProblem, passwordStrength } from './password-rules.js';

/**
 * A labelled input. The hint and the error line are tied to it with aria-describedby.
 * @param {{ label: string, name: string, type?: string, autocomplete?: string, hint?: string,
 *   attrs?: Record<string, string|undefined>, wrap?: (input: HTMLInputElement) => Node }} opts
 *   wrap: puts the input in a row with something else (the password field's Show button)
 * @returns {{ node: HTMLElement, input: HTMLInputElement }}
 */
export function field({ label, name, type = 'text', autocomplete, hint, attrs = {}, wrap = (input) => input }) {
  const id = uniqueId(`auth-${name}`);
  const hintId = hint ? `${id}-hint` : undefined;
  const input = /** @type {HTMLInputElement} */ (el('input', {
    attrs: {
      id, name, type, autocomplete, 'aria-describedby': hintId, spellcheck: 'false', ...attrs,
    },
  }));
  const node = el('div', { className: 'field' }, [
    el('label', { text: label, attrs: { for: id } }),
    wrap(input),
    hint ? el('small', { text: hint, attrs: { id: hintId } }) : null,
  ]);
  return { node, input };
}

/**
 * A password field with a Show button (a person can check what they typed).
 * @param {{ label: string, name: string, autocomplete: 'current-password'|'new-password', hint?: string }} opts
 */
export function passwordField({ label, name, autocomplete, hint }) {
  const wrap = (input) => {
    const toggle = el('button', {
      className: 'btn btn-quiet btn-sm auth-show',
      text: 'Show',
      attrs: { type: 'button', 'aria-pressed': 'false', 'aria-controls': input.getAttribute('id'), 'aria-label': `Show ${label.toLowerCase()}` },
      on: {
        click: () => {
          const showing = input.getAttribute('type') === 'text';
          input.setAttribute('type', showing ? 'password' : 'text');
          toggle.setAttribute('aria-pressed', String(!showing));
          toggle.textContent = showing ? 'Show' : 'Hide';
        },
      },
    });
    return el('div', { className: 'auth-password-row' }, [input, toggle]);
  };
  return field({ label, name, type: 'password', autocomplete, hint, attrs: { maxlength: '128', required: '' }, wrap });
}

/** A meter under a new password: how strong it is, in words too. @param {HTMLInputElement} input */
export function strengthMeter(input) {
  const bar = el('span', { className: 'auth-meter-bar', attrs: { 'data-score': '0' } });
  const words = el('span', { className: 'auth-meter-words', text: '' });
  const node = el('div', { className: 'auth-meter', attrs: { 'aria-live': 'polite' } }, [
    el('span', { className: 'auth-meter-track', attrs: { 'aria-hidden': 'true' } }, [bar]), words,
  ]);
  const update = () => {
    const value = input.value ?? '';
    const { score, label } = passwordStrength(value);
    bar.setAttribute('data-score', String(value ? score : 0));
    words.textContent = value ? `Strength: ${label}` : '';
  };
  input.addEventListener('input', update);
  update();
  return node;
}

/**
 * Two password fields with the meter; returns the checks to run before sending.
 * @param {{ email?: string }} [opts]
 */
export function newPasswordFields({ email = '' } = {}) {
  const password = passwordField({ label: 'New password', name: 'new-password', autocomplete: 'new-password', hint: 'At least 12 characters. A few words in a row works well.' });
  const confirm = passwordField({ label: 'Type it again', name: 'confirm-password', autocomplete: 'new-password' });
  return {
    nodes: [password.node, strengthMeter(password.input), confirm.node],
    password: password.input,
    problem: () => newPasswordProblem(password.input.value ?? '', { confirm: confirm.input.value ?? '', email }),
  };
}

/**
 * The line that says what went wrong (or right). Screen readers hear it when it changes.
 * @returns {{ node: HTMLElement, error: (text: string) => void, info: (text: string) => void, clear: () => void }}
 */
export function messageLine() {
  const node = el('p', { className: 'auth-message', attrs: { 'aria-live': 'polite', 'aria-atomic': 'true' } });
  node.hidden = true;
  const show = (kind) => (text) => {
    node.textContent = text;
    node.className = `auth-message ${kind}`;
    node.hidden = !text;
  };
  return { node, error: show('error'), info: show('info'), clear: () => show('info')('') };
}

/**
 * Marks a button busy while a request runs; the form can't be sent twice.
 * @param {HTMLButtonElement} button @param {boolean} on @param {string} [busyText]
 */
export function setBusy(button, on, busyText) {
  if (on) {
    button.dataset.idleText = button.textContent;
    if (busyText) button.textContent = busyText;
  } else if (button.dataset.idleText !== undefined) {
    button.textContent = button.dataset.idleText;
  }
  button.disabled = on;
  button.setAttribute('aria-busy', String(on));
}

/**
 * A form that runs `onSubmit` once at a time, with its primary button busy meanwhile.
 * @param {{ className?: string, label?: string, children: (Node|null)[], submit: HTMLButtonElement,
 *   busyText?: string, onSubmit: () => Promise<void> }} opts
 */
export function asyncForm({ className = 'auth-form', label, children, submit, busyText, onSubmit }) {
  const form = el('form', { className, attrs: { novalidate: '', 'aria-label': label } }, children);
  let running = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (running) return;
    running = true;
    setBusy(submit, true, busyText);
    clearIssues(form);
    try {
      await onSubmit();
    } finally {
      running = false;
      setBusy(submit, false);
    }
  });
  return form;
}

/** A primary submit button. @param {string} text */
export const submitButton = (text, className = 'btn btn-primary auth-submit') => /** @type {HTMLButtonElement} */ (
  el('button', { className, text, attrs: { type: 'submit' } }));

/** A button that looks like a link, for "Forgot password?" and friends. */
export const linkButton = (text, onClick) => el('button', { className: 'auth-link', text, attrs: { type: 'button' }, on: { click: onClick } });
