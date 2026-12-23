/**
 * The Members page's rules and words, kept pure for tests (spec §7.3, §12.2, §13).
 */

const DAY_MS = 86_400_000;

/**
 * The roles this person may give: only ones whose every permission they hold on the org, and Owner
 * only by an Owner (§7.3: no escalation, ever). Without a document (nothing read) every role is
 * offered and the server decides. Like the server (src/tenancy/delegation.js assertCanGive), only
 * permissions that work in this org count: with the catalogue (GET /api/permissions), those it marks
 * not entitled, or leaves out, are skipped; without it every permission counts.
 * @param {{ id: string, key?: string, permissions: string[] }[]} roles
 * @param {string[]|null} orgPerms  the capability document's orgPerms
 * @param {{ key: string, entitled: boolean }[]|null} [catalogue]
 */
export function assignableRoles(roles, orgPerms, catalogue = null) {
  if (!orgPerms) return roles;
  const mine = new Set(orgPerms);
  const works = catalogue ? new Set(catalogue.filter((p) => p.entitled).map((p) => p.key)) : null;
  const counts = (p) => !works || works.has(p);
  return roles.filter((r) => (r.permissions ?? []).filter(counts).every((p) => mine.has(p))
    && (r.key !== 'owner' || mine.has('org.owner')));
}

/**
 * "Today, 09:30", "Yesterday", "5 days ago", a date, or "Never".
 * @param {string|null|undefined} iso @param {number} nowMs
 */
export function lastActiveText(iso, nowMs) {
  const at = Date.parse(iso ?? '');
  if (!Number.isFinite(at)) return 'Never';
  const day = (ms) => Math.floor((ms - new Date(ms).getTimezoneOffset() * 60_000) / DAY_MS);
  const days = day(nowMs) - day(at);
  if (days <= 0) return `Today, ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days} days ago`;
  return new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

/** @param {string|null|undefined} iso */
export const shortDate = (iso) => {
  const at = Date.parse(iso ?? '');
  return Number.isFinite(at) ? new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' }) : '';
};

/**
 * What to tell the admin after an invitation is made or sent again; the link is shown with it
 * whenever the server gives one, so it can be passed on by hand.
 * @param {{ email: string, emailed?: boolean, link?: string }} answer @param {boolean} [again]
 */
export function invitationMessage(answer, again = false) {
  const sent = again ? 'sent the invitation again' : 'emailed an invitation';
  if (answer.emailed) {
    return answer.link
      ? `We've ${sent} to ${answer.email}. You can also copy the link below and send it yourself.`
      : `We've ${sent} to ${answer.email}.`;
  }
  return answer.link
    ? `We couldn't email ${answer.email}, because no email service is set up yet. Copy this link and send it to them yourself. Anyone with it can join, so send it only to them.`
    : `We couldn't email ${answer.email}. Try again later.`;
}

/** @param {{ link?: string }} answer @param {string} name */
export function resetLinkMessage(answer, name) {
  return answer.link
    ? `Send this link to ${name} yourself. It lets them choose a new password and works once, for 24 hours. Anyone with it can sign in as them, so send it only to them.`
    : `We couldn't make a link for ${name}. Try again.`;
}

/** Plain words for a role delete the server refused because the role is still given (409 ROLE_IN_USE). */
export function roleInUseMessage(details) {
  const d = details && !Array.isArray(details) ? details : {};
  const parts = [
    d.members ? `${d.members} ${d.members === 1 ? 'member' : 'members'}` : '',
    d.invitations ? `${d.invitations} ${d.invitations === 1 ? 'invitation' : 'invitations'}` : '',
    d.grants ? `${d.grants} ${d.grants === 1 ? 'share' : 'shares'}` : '',
  ].filter(Boolean);
  return parts.length
    ? `This role is still given to ${parts.join(', ')}. Give them another role first.`
    : 'This role is still in use. Give its members another role first.';
}
