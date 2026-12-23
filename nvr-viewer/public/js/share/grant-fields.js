/**
 * The fields of a share (spec §13 "Grants and sharing"): who, what they can do, when (between dates
 * and/or at set hours each week, in a time zone), from where (an address list) and how far back in the
 * recordings. A condition the plan lacks stays visible but off, with "Not in your plan".
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { timeZoneField, browserTimeZone } from '../time-zone-field.js';
import { scheduleGrid } from './schedule-grid.js';
import { conditionsProblem, isoFromLocal, localFromIso, parseIpList } from './share-model.js';

/** The grant fields a plan can lack, and the feature each needs (src/tenancy/grants.js FIELD_FEATURES). */
const LOCKABLE = Object.freeze({ schedule: 'sharing.schedules', ipAllow: 'sharing.ipAllowlist' });
const KEPT = 'Kept as it is: your plan no longer lets you change it.';
const NOT_IN_PLAN = 'Not in your plan';
const BACK_DAYS = Object.freeze([[null, 'All that are kept'], [1, 'The last day'], [7, 'The last 7 days'], [30, 'The last 30 days'], [90, 'The last 90 days']]);
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function select(label, options, value, hint) {
  const id = uniqueId('share-sel');
  const input = el('select', { attrs: { id, ...(hint ? { 'aria-describedby': `${id}-hint` } : {}) } }, options.map(([v, text, group]) => (group
    ? el('optgroup', { attrs: { label: group } }, v.map(([gv, gt]) => el('option', { text: gt, attrs: { value: gv } })))
    : el('option', { text, attrs: { value: String(v ?? '') } }))));
  input.value = String(value ?? '');
  return { input, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), input, hint ? el('small', { text: hint, attrs: { id: `${id}-hint` } }) : null]) };
}

/**
 * A tick box that shows its part of the form while ticked. When the plan lacks it the box is locked:
 * off for a new share, or, on a share that already has it, ticked and kept as it is (never cleared).
 */
function optional({ label, on, why, body }) {
  const id = uniqueId('share-opt');
  const box = el('input', { attrs: { type: 'checkbox', id } });
  box.checked = Boolean(on);
  box.disabled = Boolean(why);
  const reason = why && on ? KEPT : why;
  const part = el('div', { className: 'share-part' }, body);
  part.hidden = !box.checked || Boolean(why);
  box.addEventListener('change', () => { part.hidden = !box.checked; });
  return {
    box,
    node: el('div', { className: 'share-optional' }, [
      el('label', { className: 'check', attrs: { for: id } }, [box, el('span', { text: label }), reason ? el('span', { className: 'org-perm-why', text: reason }) : null]),
      part,
    ]),
  };
}

const ORG_HINT = 'Everyone there can use it as far as their own role in that organisation allows. Its owners decide who that is.';

function whoField({ members, groups, orgs, canEmail }) {
  const options = [['', 'Choose…']];
  if (members.length) options.push([members.map((m) => [`user:${m.user.id}`, m.user.name ? `${m.user.name} (${m.user.email})` : m.user.email]), null, 'Members']);
  if (groups.length) options.push([groups.map((g) => [`group:${g.id}`, g.name]), null, 'Groups']);
  if (orgs.length) options.push([orgs.map((o) => [`org:${o.id}`, o.name]), null, 'Other organisations']);
  if (canEmail) options.push(['email', 'Someone else, by email address…']);
  const who = select('Share with', options, '');
  const email = field({ label: 'Their email address', name: 'share-email', type: 'email', autocomplete: 'off', hint: 'They need an account; if they have none, they get an invitation to make one.' });
  email.node.hidden = true;
  const orgHint = el('p', { className: 'muted share-hint', text: ORG_HINT, attrs: { 'aria-live': 'polite' } });
  orgHint.hidden = true;
  who.input.addEventListener('change', () => {
    email.node.hidden = who.input.value !== 'email';
    orgHint.hidden = !who.input.value.startsWith('org:');
  });
  const read = () => {
    const v = who.input.value;
    if (!v) return { error: 'Choose who to share with.' };
    if (v === 'email') {
      const address = String(email.input.value ?? '').trim();
      return EMAIL.test(address) ? { email: address } : { error: 'Check the email address.' };
    }
    const [type, id] = [v.slice(0, v.indexOf(':')), v.slice(v.indexOf(':') + 1)];
    return { subject: { type, id } };
  };
  return { nodes: [who.node, orgHint, email.node], read };
}

/**
 * The time typed, or the grant's own time when the box still shows it: the box holds minutes, so an
 * untouched time keeps its seconds instead of being cut on every save.
 */
export function keptIso(original, typed) {
  return original && typed === localFromIso(original) ? original : isoFromLocal(typed);
}

/** Dates are part of sharing itself; only the weekly hours need sharing.schedules. */
function whenFields({ caps, grant, timezone }) {
  const why = caps.feature('sharing.schedules') ? null : NOT_IN_PLAN;
  const from = field({ label: 'From', name: 'share-from', type: 'datetime-local', autocomplete: 'off' });
  const until = field({ label: 'Until', name: 'share-until', type: 'datetime-local', autocomplete: 'off' });
  from.input.value = localFromIso(grant?.validFrom);
  until.input.value = localFromIso(grant?.validUntil);
  const dates = optional({ label: 'Only between dates', on: Boolean(grant?.validFrom || grant?.validUntil), why: null,
    body: [el('div', { className: 'share-dates' }, [from.node, until.node])] });
  const tz = timeZoneField(grant?.schedule?.tz ?? timezone ?? browserTimeZone(), uniqueId('share-tz'));
  const grid = scheduleGrid({ windows: grant?.schedule?.windows ?? [] });
  const hours = optional({ label: 'Only at set hours each week', on: Boolean(grant?.schedule), why, body: [tz.node, grid.node] });
  const read = () => ({
    validFrom: dates.box.checked ? keptIso(grant?.validFrom, from.input.value) : null,
    validUntil: dates.box.checked ? keptIso(grant?.validUntil, until.input.value) : null,
    schedule: hours.box.checked ? { tz: String(tz.input.value ?? '').trim(), windows: grid.windows() } : null,
  });
  return { nodes: [el('h3', { className: 'share-sub', text: 'When' }), dates.node, hours.node], read };
}

function whereField({ caps, grant }) {
  const why = caps.feature('sharing.ipAllowlist') ? null : NOT_IN_PLAN;
  const id = uniqueId('share-ip');
  const text = el('textarea', { attrs: { id, rows: '3', spellcheck: 'false', autocomplete: 'off', 'aria-describedby': `${id}-hint` } });
  text.value = (grant?.ipAllow ?? []).join('\n');
  const where = optional({ label: 'Only from certain networks', on: Boolean(grant?.ipAllow?.length), why, body: [el('div', { className: 'field' }, [
    el('label', { text: 'Addresses or networks, one per line', attrs: { for: id } }), text,
    el('small', { text: 'For example 203.0.113.7 or 203.0.113.0/24.', attrs: { id: `${id}-hint` } }),
  ])] });
  return { nodes: [where.node], read: () => (where.box.checked ? parseIpList(text.value) : null) };
}

function backField(grant) {
  const current = grant?.playbackMaxDays ?? null;
  const choices = BACK_DAYS.some(([v]) => v === current) ? BACK_DAYS : [...BACK_DAYS, [current, `The last ${current} days`]];
  const back = select('Recordings they can watch', choices, current, 'Only matters if what they can do includes recordings.');
  return { nodes: [back.node], read: () => (back.input.value ? Number(back.input.value) : null) };
}

/**
 * The limits of a share on their own: when, from where, how far back, and a note. For grantFields and for the
 * "give access" screen, where each place has its own (access-dialog.js).
 * @param {{ caps: object, grant?: object|null, timezone?: string, now?: () => number }} opts
 * @returns {{ nodes: Node[], read: () => ({ error: string } | { value: object }) }}  value: every limit, null when unset
 */
export function limitFields({ caps, grant = null, timezone, now = Date.now }) {
  const when = whenFields({ caps, grant, timezone });
  const where = whereField({ caps, grant });
  const back = backField(grant);
  const note = field({ label: 'Note (optional)', name: 'share-note', autocomplete: 'off', attrs: { maxlength: '300' } });
  note.input.value = grant?.note ?? '';
  const read = () => {
    const times = when.read();
    const ipAllow = where.read();
    // An end that has passed is refused only when it was typed: an expired share can still be changed.
    const untilTyped = times.validUntil !== (grant?.validUntil ?? null);
    const problem = conditionsProblem({ ...times, windows: times.schedule?.windows ?? null, ipAllow }, untilTyped ? now() : Number.NEGATIVE_INFINITY);
    if (problem) return { error: problem };
    return { value: { ...times, ipAllow, playbackMaxDays: back.read(), note: String(note.input.value ?? '').trim() || null } };
  };
  return { nodes: [...when.nodes, el('h3', { className: 'share-sub', text: 'Limits' }), ...where.nodes, ...back.nodes, note.node], read };
}

/** A role that gives nothing by itself (the built-in "Chosen places only") is no use on a share. */
const shareable = (roles, grant) => roles.filter((r) => !r.permissions || r.permissions.length > 0 || r.id === grant?.role?.id);

/**
 * @param {{ caps: object, roles: object[], members?: object[], groups?: object[], orgs?: object[], canEmail?: boolean,
 *   grant?: object|null, whoFixed?: boolean, timezone?: string, now?: () => number }} opts  `grant` set: editing (no "who");
 *   `whoFixed`: a new share whose subject the caller already knows (a group's page), so no "who" either;
 *   `orgs`: other organisations it may go to (sharing.crossOrg), as {id, name}
 * @returns {{ nodes: Node[], read: () => ({ error: string } | { value: object, email?: string, subject?: object }) }}
 */
export function grantFields({ caps, roles, members = [], groups = [], orgs = [], canEmail = false, grant = null, whoFixed = false, timezone, now = Date.now }) {
  const who = grant || whoFixed ? null : whoField({ members, groups, orgs, canEmail });
  const role = select('What they can do', [['', 'Choose…'], ...shareable(roles, grant).map((r) => [r.id, r.name])], grant?.role?.id ?? '');
  const limits = limitFields({ caps, grant, timezone, now });
  const nodes = [...(who?.nodes ?? []), role.node, ...limits.nodes];

  const read = () => {
    const target = who ? who.read() : {};
    if (target.error) return target;
    if (!role.input.value) return { error: 'Choose what they can do.' };
    const limit = limits.read();
    if (limit.error) return limit;
    return { ...target, value: withoutLocked({ roleId: role.input.value, ...limit.value }, caps) };
  };
  return { nodes, read };
}

/**
 * The value without the fields the plan lacks: they are left out, never sent as null, so a save after a
 * downgrade keeps the share's hours and networks as they were instead of clearing them.
 */
export function withoutLocked(value, caps) {
  const locked = Object.entries(LOCKABLE).filter(([, feature]) => !caps.feature(feature)).map(([key]) => key);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !locked.includes(key)));
}

/** A create body without the empty conditions (a field the plan lacks must not be sent, even as null). */
export const withoutEmpty = (value) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined));
