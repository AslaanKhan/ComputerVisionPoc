/**
 * Rules and words for making an organisation and moving it under an integrator (platform console,
 * spec §12.4 POST / PATCH /api/platform/orgs). Pure, for tests; the dialogs are org-create-dialog.js
 * and org-move-dialog.js.
 */

/** As the server checks it (src/platform/orgs.js). */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const NAME_MAX = 100;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Kinds staff may make here (the platform org is never made). */
export const ORG_KINDS = Object.freeze([['business', 'Business'], ['personal', 'Personal'], ['integrator', 'Integrator']]);

/** Kinds that may sit under an integrator (spec §6.4). @param {string} kind */
export const canHaveParent = (kind) => kind === 'business' || kind === 'personal';

/**
 * A short name from the full one: "Acme Security (Pune)" → "acme-security-pune". May still be too
 * short for the server (3 at least); the person can change it.
 * @param {string} name
 */
export function slugFrom(name) {
  return String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
}

/**
 * The new org's fields checked before sending, as the server's VALIDATION issues would be.
 * @param {{ name: string, slug: string, ownerEmail: string, plan: string }} input
 * @returns {{ path: string, message: string }[]}
 */
export function createIssues({ name, slug, ownerEmail, plan }) {
  return [
    !name.trim() ? { path: 'name', message: 'Type the organisation\'s name.' } : null,
    name.trim().length > NAME_MAX ? { path: 'name', message: `Keep the name to ${NAME_MAX} characters.` } : null,
    !SLUG_PATTERN.test(slug) ? { path: 'slug', message: 'Use 3 to 40 lower-case letters, digits and dashes, not starting or ending with a dash.' } : null,
    !plan ? { path: 'plan', message: 'Pick a plan.' } : null,
    !EMAIL.test(ownerEmail.trim()) ? { path: 'ownerEmail', message: 'Type the email address of the person who will own it.' } : null,
  ].filter(Boolean);
}

/** An error carrying field issues, shown by form-issues.js under each field. */
export const issuesError = (issues) => Object.assign(new Error(issues[0]?.message ?? 'Check the form.'), {
  code: 'VALIDATION', details: { issues },
});

/**
 * Plain words for a refused create or move. @param {{ code?: string, message?: string, details?: object }} err
 * @param {{ parentName?: string|null }} [ctx]
 */
export function orgAdminError(err, { parentName = null } = {}) {
  switch (err?.code) {
    case 'NAME_TAKEN':
      return 'Another organisation already uses this short name. Pick another one.';
    case 'LIMIT_REACHED': {
      const limit = err.details?.limit;
      const who = parentName ?? 'This integrator';
      return `${who} already has ${limit ?? 'as many'} customer organisations, the most its plan allows.`;
    }
    case 'PERMISSION_DENIED':
      return err.message && !/^You do not have permission/.test(err.message)
        ? err.message : 'Your staff role or the organisations you look after don\'t allow this.';
    case 'NOT_FOUND':
      return 'That organisation no longer exists, or is outside the organisations you look after.';
    default:
      return err?.message || 'That didn\'t work. Try again.';
  }
}

/**
 * Where an org may move: top level (when it has a parent now) and every live integrator but its own.
 * @param {{ parentOrgId?: string|null }} org @param {{ id: string, name: string, status?: string }[]} integrators
 * @returns {{ value: string, label: string }[]} value '' is the top level
 */
export function moveTargets(org, integrators) {
  const top = org.parentOrgId ? [{ value: '', label: 'No integrator (top level)' }] : [];
  const others = integrators.filter((i) => i.id !== org.parentOrgId && i.status !== 'pending_deletion')
    .sort((a, b) => a.name.localeCompare(b.name)).map((i) => ({ value: i.id, label: i.name }));
  return [...top, ...others];
}

/**
 * What a move means, said before it is sent.
 * @param {string} orgName @param {string|null} toName null: the top level
 */
export function moveSentence(orgName, toName) {
  if (!toName) {
    return `${orgName} becomes a top-level organisation. Its features then follow its own plan only, and its integrator can no longer open it or change its features.`;
  }
  return `${orgName} becomes a customer of ${toName}. People at ${toName} who look after customers can then open it, and any feature ${toName}'s own plan doesn't include turns off for ${orgName}.`;
}
