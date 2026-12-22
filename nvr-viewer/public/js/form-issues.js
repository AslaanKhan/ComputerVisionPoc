/**
 * Field-level messages for a refused form (spec §12: a 400 VALIDATION carries
 * details.issues [{ path, message }]). Each issue goes under the field it is about, which is marked
 * aria-invalid and described by it; the form's own message line still says the first one.
 * A field is matched by its input's name or data-field against the issue's last path segment,
 * ignoring case and dashes ("confirm-slug" is confirmSlug, "support-reason" ends in reason).
 */
import { el } from './dom.js';
import { uniqueId } from './dialog-helpers.js';

const ISSUE_CLASS = 'field-issue';
const flat = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The issues of an error, or of the error it wraps (`cause`). Pure, for tests.
 * @param {unknown} err @returns {{ path: string[], message: string }[]}
 */
export function issuesOf(err) {
  const raw = err?.details?.issues ?? err?.cause?.details?.issues;
  if (!Array.isArray(raw)) return [];
  return raw.filter((i) => i && typeof i.message === 'string' && i.message)
    .map((i) => ({ path: (Array.isArray(i.path) ? i.path : String(i.path ?? '').split('.')).map(String).filter(Boolean), message: i.message }));
}

/** Does this field's name stand for the issue's path? Pure, for tests. */
export function fieldMatches(name, path) {
  const key = flat(path.filter((p) => !/^\d+$/.test(p)).at(-1));
  const n = flat(name);
  return Boolean(key && n) && (n === key || n.endsWith(key) || (n.length >= 4 && key.endsWith(n)));
}

function controlOf(wrapper) {
  return wrapper.querySelector('input') ?? wrapper.querySelector('select') ?? wrapper.querySelector('textarea');
}

/** Removes the messages and marks a previous showIssues left. @param {HTMLElement} container */
export function clearIssues(container) {
  if (!container) return;
  [...container.querySelectorAll(`.${ISSUE_CLASS}`)].forEach((n) => n.remove());
  [...container.querySelectorAll('.field')].forEach((wrapper) => {
    const control = controlOf(wrapper);
    if (!control || control.getAttribute('aria-invalid') !== 'true') return;
    control.removeAttribute('aria-invalid');
    const kept = String(control.getAttribute('aria-describedby') ?? '').split(' ').filter((id) => id && !id.startsWith('field-issue'));
    if (kept.length) control.setAttribute('aria-describedby', kept.join(' '));
    else control.removeAttribute('aria-describedby');
  });
}

/**
 * Puts each issue under its field. @param {HTMLElement} container @param {unknown} err
 * @returns {{ path: string[], message: string }[]} the issues no field was found for
 */
export function showIssues(container, err) {
  clearIssues(container);
  const issues = issuesOf(err);
  if (!container || !issues.length) return issues;
  const wrappers = [...container.querySelectorAll('.field')].map((w) => ({ w, control: controlOf(w) })).filter((x) => x.control);
  const used = new Set();
  return issues.filter((issue) => {
    const hit = wrappers.find(({ w, control }) => !used.has(w)
      && fieldMatches(control.getAttribute('data-field') || control.getAttribute('name'), issue.path));
    if (!hit) return true;
    used.add(hit.w);
    const id = uniqueId(ISSUE_CLASS);
    hit.w.append(el('small', { className: ISSUE_CLASS, text: issue.message, attrs: { id } }));
    hit.control.setAttribute('aria-invalid', 'true');
    hit.control.setAttribute('aria-describedby', [hit.control.getAttribute('aria-describedby'), id].filter(Boolean).join(' '));
    return false;
  });
}

/**
 * A refused save as one line, for a window without a message under each field: the error, then each
 * issue led by the name `label` gives its path (no name: the issue alone). Pure, for tests.
 * @param {unknown} err @param {(path: string[]) => string|null} [label] @returns {string}
 */
export function refusalText(err, label = () => null) {
  const lines = issuesOf(err).map((i) => {
    const what = label(i.path);
    return what ? `${what}: ${i.message}` : i.message;
  });
  return [String(err?.message ?? ''), ...new Set(lines)].filter(Boolean).join(' ');
}
