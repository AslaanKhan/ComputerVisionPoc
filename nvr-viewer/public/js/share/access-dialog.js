/**
 * "Invite and give access": one screen for who (someone new, a member, a group), where (everything, or any
 * sites, recorders and cameras) and what on each place, with limits, a summary in plain words, and copying
 * another person's access. It is sent as one request, which the server does whole or not at all
 * (src/identity/invitations.js for someone new, src/tenancy/access.js for the rest).
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { checklist } from '../org/checklist.js';
import { assignableRoles } from '../org/members-model.js';
import { formDialog } from '../org/org-dialog.js';
import {
  EVERYTHING, changesBetween, copyRows, eachRow, invitationBody, nothingChanged, placeWords, rowsNeedingRole, rowsOf, rowsProblem, summaryLines,
} from './access-model.js';
import { rolesFor } from './access-row.js';
import { accessTree } from './access-tree.js';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const NEW = 'new';
const nameOf = (m) => m.user.name || m.user.email;

/** Everything the screen needs, read together. A list that may not be read is left out, not fatal. */
async function readAll({ api, caps, orgId }) {
  const invites = caps.can('members.manage') && caps.feature('members.invite');
  const [places, grants, roles, members, groups, catalogue] = await Promise.all([
    api.places(orgId), api.grants(orgId), api.roles(orgId), api.members(orgId).catch(() => []),
    caps.feature('members.groups') ? api.groups(orgId).catch(() => []) : [], api.permissions().catch(() => null)]);
  const mine = caps.current()?.orgPerms ?? null;
  return { places, grants, roles, members, groups, invites, giveable: assignableRoles(roles, mine, catalogue),
    can: { entitled: catalogue && new Set(catalogue.filter((p) => p.entitled).map((p) => p.key)), mine: mine && new Set(mine) } };
}

/** A labelled select whose options may be grouped: [value, text] or [[[value, text]…], heading]. */
function picker(label, options) {
  const id = uniqueId('access-pick');
  const one = ([value, text]) => el('option', { text, attrs: { value } });
  const input = el('select', { attrs: { id } }, options.map(([value, text]) => (Array.isArray(value)
    ? el('optgroup', { attrs: { label: text } }, value.map(one)) : one([value, text]))));
  return { input, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), input]) };
}

const people = (list) => list.map((m) => [`user:${m.user.id}`, m.user.name ? `${m.user.name} (${m.user.email})` : m.user.email]);
const groupOptions = (list) => list.map((g) => [`group:${g.id}`, g.name]);
const grouped = (members, groups) => [members.length ? [people(members), 'Members'] : null, groups.length ? [groupOptions(groups), 'Groups'] : null].filter(Boolean);

/** "user:u1" → {type, id}; someone new → {type: 'new'}. */
const subjectOf = (value) => (value === NEW ? { type: NEW } : { type: value.slice(0, value.indexOf(':')), id: value.slice(value.indexOf(':') + 1) });

/** Why the "Everything" line cannot be changed for this person, or ''. */
function everythingWhy(subject, member, data, caps) {
  if (subject.type !== 'user') return '';
  const role = data.roles.find((r) => r.id === member?.role?.id);
  const name = member?.role?.name ?? 'Their role';
  if (!caps.can('members.manage')) return `${name}: you can't change roles`;
  return role && !data.giveable.includes(role) ? `${name}: you can't change this role` : '';
}

/** What the screen holds, and what follows from it. Kept apart from how it is drawn. */
function createState({ data, caps, org }) {
  let subject = { type: NEW };
  let before = new Map();
  let rows = new Map();
  let others = 0;
  let saw = null;
  const memberOf = (s) => (s.type === 'user' ? data.members.find((m) => m.user.id === s.id) : null);
  const read = (s) => rowsOf({ subject: s, role: memberOf(s)?.role ?? null, grants: data.grants, roles: data.roles, orgId: org.id });
  /** What this screen showed of them: the server refuses the change when it is no longer so. */
  const seen = (s) => ({ ...(memberOf(s)?.role ? { roleId: memberOf(s).role.id } : {}),
    grantIds: data.grants.filter((g) => g.subject?.type === s.type && g.subject.id === s.id).map((g) => g.id) });
  const canMakeRoles = caps.can('roles.manage') && caps.feature('roles.custom');
  return {
    choose(next) {
      subject = next;
      ({ rows: before, others } = next.type === NEW ? { rows: new Map(), others: 0 } : read(next));
      rows = before;
      saw = next.type === NEW ? null : seen(next);
    },
    setRows(next) { rows = next; },
    /** Takes another person's access; a line this person may not change stays. @returns {string[]} what was left out */
    copy(from) {
      const copied = copyRows(read(from).rows, { giveable: data.giveable, feature: (f) => caps.feature(f) });
      const locked = everythingWhy(subject, memberOf(subject), data, caps) && rows.get(EVERYTHING);
      rows = new Map([...copied.rows].filter(([k]) => k !== EVERYTHING || !locked));
      if (locked) rows = new Map([[EVERYTHING, locked], ...rows]);
      return copied.skipped;
    },
    get subject() { return subject; },
    get rows() { return rows; },
    get before() { return before; },
    get seen() { return saw; },
    get others() { return others; },
    get why() { return everythingWhy(subject, memberOf(subject), data, caps); },
    memberOf,
    problem: () => rowsProblem(rows, { roles: data.roles, can: data.can, canMakeRoles }),
    changes: () => changesBetween({ before, after: rows, subjectType: subject.type, roles: data.roles, can: data.can }),
  };
}

/** The lines under "What this gives". Pure, for tests. */
export function summaryText({ who, state, data, org, groupNames = [] }) {
  const lines = summaryLines(who, state.rows, data.roles);
  const notes = [];
  const gone = [...state.before].filter(([k]) => !state.rows.has(k)).map(([, r]) => placeWords(r.resource));
  if (gone.length) notes.push(`Taken away: ${gone.join(', ')}.`);
  if (groupNames.length) notes.push(`${who} also ${who === 'They' ? 'get' : 'gets'} what is shared with ${groupNames.join(', ')}.`);
  else if (!state.rows.size) notes.push(state.subject.type === NEW ? 'Nothing is ticked yet.' : `${who} can see nothing in ${org.name}.`);
  if (state.rows.size && !state.rows.has(EVERYTHING)) notes.push(`Nothing else in ${org.name}.`);
  if (state.others) notes.push(`${state.others} more ${state.others === 1 ? 'share' : 'shares'} on the same places stay as they are: see Settings > Sharing.`);
  if (rowsNeedingRole(state.rows, data.roles, data.can).length && !state.problem()) notes.push('A new role with these actions will be added to your roles.');
  return { lines, notes };
}

function summaryBox() {
  const body = el('div', { className: 'access-summary-lines', attrs: { 'aria-live': 'polite' } });
  return {
    node: el('section', { className: 'access-summary', attrs: { 'aria-label': 'What this gives' } }, [el('h3', { className: 'share-sub', text: 'What this gives' }), body]),
    show: ({ lines, notes }) => body.replaceChildren(
      ...lines.map((l) => el('p', {}, [el('span', { text: l.text }), l.limits ? el('span', { className: 'muted', text: ` ${l.limits}` }) : null])),
      ...notes.map((text) => el('p', { className: 'muted', text }))),
  };
}

/** "Set every ticked place to…": shown once there are two. */
function bulkPicker(data, onPick) {
  const roles = rolesFor({ resource: { type: 'camera', id: '' }, what: {} }, { roles: data.roles, giveable: data.giveable, isGroup: false });
  const pick = picker('Set every ticked place to', [['', 'Choose…'], ...roles.map((r) => [r.id, r.name])]);
  pick.node.classList.add('access-bulk');
  pick.input.addEventListener('change', () => { if (pick.input.value) onPick({ roleId: pick.input.value }); pick.input.value = ''; });
  return pick.node;
}

/** The people and groups to choose from, the email of someone new, and the groups they join. */
function whoFields({ data, caps, meId, who }) {
  const others = data.members.filter((m) => m.user.id !== meId);
  const options = [...(data.invites ? [[NEW, 'Someone new, by email']] : []), ...grouped(others, data.groups)];
  const choose = picker('Who', options);
  choose.input.value = who.type === NEW ? NEW : `${who.type}:${who.id}`;
  const email = field({ label: 'Email address', name: 'invite-email', type: 'email', autocomplete: 'off', attrs: { required: '', maxlength: '254' } });
  const copy = picker('Copy access from (optional)', [['', 'Nobody'], ...grouped(data.members, data.groups)]);
  const groups = data.groups.length && caps.can('groups.manage')
    ? checklist({ legend: 'Groups (optional)', items: data.groups.map((g) => ({ value: g.id, label: g.name })) }) : null;
  return { choose, email, copy, groups };
}

/** Sends what the screen holds; throws the reason when it cannot be sent. */
async function send({ api, caps, orgId, state, data, email, groupIds }) {
  const problem = state.problem();
  if (problem) throw new Error(problem);
  if (state.subject.type !== NEW) {
    const changes = state.changes();
    if (nothingChanged(changes)) throw new Error('Nothing has changed yet.');
    return { gave: await api.giveAccess(orgId, { subject: state.subject, ...changes, seen: state.seen }) };
  }
  if (!EMAIL.test(email)) throw new Error('Type the person\'s email address, like name@example.com.');
  const member = data.members.find((m) => m.user.email?.toLowerCase() === email.toLowerCase());
  if (member) throw new Error(`${nameOf(member)} is already a member. Choose them under "Who" to change their access.`);
  if (!state.rows.size && !groupIds.length) throw new Error('Tick at least one place, or a group.');
  const { access, ...role } = invitationBody(state.rows, data.can);
  // Support staff are not members, so an invitation with places cannot rest on their rights: a role alone goes the plain way.
  const plain = caps.current()?.support && role.roleId && !access.length;
  return { invited: await api.invite(orgId, { email, ...role, ...(plain ? {} : { access }), ...(groupIds.length ? { groupIds } : {}) }) };
}

const copiedText = (name, skipped, joined) => [`Copied from ${name}.`,
  skipped.length ? `Left out, because you can't give it: ${skipped.join(', ')}.` : '', joined].filter(Boolean).join(' ');

/**
 * Opens the screen. → null when cancelled, {invited} (the invitation, with its link) or {gave} (the grants now).
 * @param {{ api: object, caps: object, meId: string, who?: { type: 'new'|'user'|'group', id?: string }, timezone?: string }} opts
 * @returns {Promise<{ invited?: object, gave?: object, name: string }|null>}
 */
export async function openAccessDialog({ api, caps, meId, who = { type: NEW }, timezone }) {
  const org = caps.current().org;
  const data = await readAll({ api, caps, orgId: org.id });
  const state = createState({ data, caps, org });
  const f = whoFields({ data, caps, meId, who });
  const summary = summaryBox();
  const copied = el('p', { className: 'muted access-copied', attrs: { 'aria-live': 'polite' } });
  const tree = accessTree({ org, places: data.places, env: { roles: data.roles, giveable: data.giveable, can: data.can, caps, timezone },
    onChange: (rows) => { state.setRows(rows); draw(); } });
  const redraw = () => { tree.set(state.rows, { isGroup: state.subject.type === 'group', everythingWhy: state.why }); draw(); };
  const bulk = bulkPicker(data, (what) => { state.setRows(eachRow(state.rows, { what }, [EVERYTHING])); redraw(); });
  const sendWords = () => (state.subject.type === NEW ? 'Send invitation' : 'Save access');
  const groupIds = () => (state.subject.type === NEW ? f.groups?.values() ?? [] : []);
  const groupName = (id) => data.groups.find((g) => g.id === id)?.name ?? 'the group';
  const emailNow = () => String(f.email.input.value ?? '').trim();
  const nameNow = () => {
    if (state.subject.type === 'group') return `Everyone in ${groupName(state.subject.id)}`;
    return state.subject.type === 'user' ? nameOf(state.memberOf(state.subject)) : emailNow() || 'They';
  };

  function draw() {
    bulk.hidden = [...state.rows.keys()].filter((k) => k !== EVERYTHING).length < 2;
    const names = state.subject.type === 'user' ? (state.memberOf(state.subject)?.groups ?? []).map((g) => g.name) : groupIds().map(groupName);
    summary.show(summaryText({ who: nameNow(), state, data, org, groupNames: names }));
  }
  function choose() {
    state.choose(subjectOf(f.choose.input.value));
    const isNew = state.subject.type === NEW;
    f.email.node.hidden = !isNew;
    if (f.groups) f.groups.node.hidden = !isNew;
    f.copy.input.value = '';
    copied.textContent = '';
    const send = f.choose.input.closest('dialog')?.querySelector('button[type=submit]');
    if (send) send.textContent = sendWords();
    redraw();
  }
  function copy() {
    if (!f.copy.input.value) return;
    const from = subjectOf(f.copy.input.value);
    const skipped = state.copy(from);
    const theirs = state.memberOf(from)?.groups ?? [];
    const isNew = state.subject.type === NEW;
    if (isNew) theirs.forEach((g) => { const box = f.groups?.boxOf(g.id); if (box) box.checked = true; });
    const missed = theirs.filter((g) => !isNew || !f.groups?.boxOf(g.id)).map((g) => g.name);
    copied.textContent = copiedText(from.type === 'group' ? groupName(from.id) : nameOf(state.memberOf(from)), skipped,
      missed.length ? `Not copied: being in ${missed.join(', ')}.` : '');
    redraw();
  }
  f.choose.input.addEventListener('change', choose);
  f.copy.input.addEventListener('change', copy);
  f.email.input.addEventListener('input', draw);
  f.groups?.node.addEventListener('change', draw);
  choose();

  const answer = await formDialog({
    title: 'Invite and give access', className: 'access-dialog',
    fields: [el('div', { className: 'access-layout' }, [
      el('div', { className: 'access-who' }, [f.choose.node, f.email.node, f.copy.node, copied, f.groups?.node]),
      el('div', { className: 'access-where' }, [
        el('div', { className: 'access-where-head' }, [el('h3', { className: 'share-sub', text: 'Where, and what they can do there' }), bulk]),
        el('p', { className: 'muted share-hint', text: 'What you give on a place also counts for everything inside it, so those places show as included.' }), tree.node]),
      summary.node])],
    submitLabel: sendWords(), busyText: 'Saving…',
    submit: () => send({ api, caps, orgId: org.id, state, data, email: emailNow(), groupIds: groupIds() }),
  });
  return answer && { ...answer, name: nameNow() };
}
