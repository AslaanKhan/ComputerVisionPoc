/**
 * "New guest link" (spec §9.8, §12.3, T6.7): a link that opens one camera or one saved view without an
 * account, or downloads one saved video or evidence pack. What it shows, live and/or recordings, how long
 * it works (within the plan's longest), and optionally a password, a number of opens, the networks it
 * opens from and the stretch of recordings.
 * The address is shown once, to copy: there is no email service yet.
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog, linkDialog } from '../org/org-dialog.js';
import { checklist } from '../org/checklist.js';
import { isoFromLocal, parseIpList, ipListProblem } from './share-model.js';

/** The longest password a guest link takes (src/tenancy/share-link-rows.js). */
const LINK_PASSWORD_MAX = 128;

const DAY_MS = 86_400_000;
const LENGTHS = Object.freeze([[1 / 24, '1 hour'], [1, '1 day'], [7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year']]);
const PERMS = Object.freeze([{ value: 'live.view', label: 'Watch live' }, { value: 'playback.view', label: 'Watch recordings' }]);

/** The lengths the plan allows (limit.guestLinkDays; null: any). @param {number|null|undefined} maxDays */
export const lengthsWithin = (maxDays) => LENGTHS.filter(([days]) => maxDays === null || maxDays === undefined || days <= maxDays);

/** Camera and view choices: [value, label, group?] rows for a select. */
export function whatChoices(recorders, views) {
  const groups = recorders.filter((r) => r.cameras.length).map((r) => [r.cameras.map((c) => [`camera:${c.uuid}`, `${r.name}: ${c.name || `Camera ${c.cameraNo}`}`]), null, r.name]);
  const saved = views.filter((v) => v.id).map((v) => [`view:${v.id}`, v.name || 'A saved view']);
  return [['', 'Choose…'], ...groups, ...(saved.length ? [[saved, null, 'Saved views']] : [])];
}

function select(label, rows, value = '') {
  const id = uniqueId('link-sel');
  const input = el('select', { attrs: { id } }, rows.map(([v, text, group]) => (group
    ? el('optgroup', { attrs: { label: group } }, v.map(([gv, gt]) => el('option', { text: gt, attrs: { value: gv } })))
    : el('option', { text, attrs: { value: String(v) } }))));
  input.value = String(value);
  return { input, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), input]) };
}

const textOf = (input) => String(input.value ?? '').trim();

/** How long it works, its name, a password, a number of opens and the networks: every kind of link has these. */
function commonFields({ caps, now }) {
  const lengths = lengthsWithin(caps.current()?.limits?.['limit.guestLinkDays']?.max);
  const length = select('Works for', lengths.map(([d, t]) => [String(d), t]), String(lengths.find(([d]) => d === 1)?.[0] ?? lengths[0]?.[0] ?? ''));
  const label = field({ label: 'Name (optional)', name: 'link-label', autocomplete: 'off', hint: 'Only you and other admins see it, in the list of links.', attrs: { maxlength: '80' } });
  const password = field({ label: 'Password (optional)', name: 'link-password', type: 'password', autocomplete: 'new-password', hint: 'At least 8 characters. Tell it to the guest another way than the link.', attrs: { maxlength: String(LINK_PASSWORD_MAX) } });
  const uses = field({ label: 'How many times it opens (optional)', name: 'link-uses', type: 'number', autocomplete: 'off', attrs: { min: '1', max: '1000000' } });
  const ipOk = caps.feature('sharing.ipAllowlist');
  const ips = field({ label: ipOk ? 'Only from these networks (optional)' : 'Only from these networks: not in your plan', name: 'link-ips', autocomplete: 'off', hint: 'Addresses or networks separated by commas, e.g. 203.0.113.0/24.' });
  ips.input.disabled = !ipOk;

  const read = () => {
    if (!length.input.value) return { error: 'Your plan does not allow guest links this long.' };
    const pass = String(password.input.value ?? '');
    if (pass && pass.length < 8) return { error: 'Use at least 8 characters for the password.' };
    if (pass.length > LINK_PASSWORD_MAX) return { error: `Use at most ${LINK_PASSWORD_MAX} characters for the password.` };
    const maxUses = uses.input.value ? Number(uses.input.value) : null;
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) return { error: 'The number of opens must be a whole number, 1 or more.' };
    const ipAllow = ipOk ? parseIpList(ips.input.value) : [];
    const ipProblem = ipListProblem(ipAllow);
    if (ipProblem) return { error: ipProblem };
    return { body: {
      validUntil: new Date(now() + Number(length.input.value) * DAY_MS).toISOString(),
      ...(pass ? { password: pass } : {}), ...(maxUses ? { maxUses } : {}), ...(ipAllow.length ? { ipAllow } : {}),
      ...(textOf(label.input) ? { label: textOf(label.input) } : {}),
    } };
  };
  return { top: [length.node, label.node], limits: [password.node, uses.node, ips.node], read };
}

/** For a camera or a saved view: what it opens, live and/or recordings, and which stretch of recordings. */
function choiceFields({ recorders, views }) {
  const what = select('What it opens', whatChoices(recorders, views));
  const perms = checklist({ legend: 'What the guest can do', items: PERMS, selected: ['live.view'] });
  const from = field({ label: 'Recordings from (optional)', name: 'link-pb-from', type: 'datetime-local', autocomplete: 'off' });
  const to = field({ label: 'Recordings until (optional)', name: 'link-pb-to', type: 'datetime-local', autocomplete: 'off' });
  const read = () => {
    const [type, ...rest] = what.input.value.split(':');
    if (!type) return { error: 'Choose what the link opens.' };
    const permissions = perms.values();
    if (!permissions.length) return { error: 'Tick at least one thing the guest can do.' };
    const playbackFrom = isoFromLocal(from.input.value);
    const playbackTo = isoFromLocal(to.input.value);
    if (playbackFrom && playbackTo && Date.parse(playbackTo) <= Date.parse(playbackFrom)) return { error: 'The recordings must end after they start.' };
    return { body: { resource: { type, id: rest.join(':') }, permissions, ...(playbackFrom ? { playbackFrom } : {}), ...(playbackTo ? { playbackTo } : {}) } };
  };
  return { top: [what.node, perms.node], limits: [el('div', { className: 'share-dates' }, [from.node, to.node])], read };
}

/**
 * The form's fields and what they hold as a create body (or an error in words).
 * @param {{ caps: object, now: () => number, fixed?: FixedLink|null, recorders?: object[], views?: object[] }} opts
 */
function linkFields({ caps, now, fixed = null, recorders = [], views = [] }) {
  const common = commonFields({ caps, now });
  const choice = fixed ? null : choiceFields({ recorders, views });
  const read = () => {
    const picked = choice ? choice.read() : { body: { resource: fixed.resource, permissions: fixed.permissions } };
    if (picked.error) return picked;
    const rest = common.read();
    return rest.error ? rest : { body: { ...picked.body, ...rest.body } };
  };
  const nodes = [...(choice?.top ?? []), ...common.top, el('h3', { className: 'share-sub', text: 'Limits (optional)' }), ...common.limits, ...(choice?.limits ?? [])];
  return { nodes, read };
}

/** The org's recorders with the cameras guest links can name (those with a uuid). */
async function loadChoices(api) {
  const recorders = await api.recorders();
  const withCameras = await Promise.all(recorders.map(async (r) => ({ ...r, cameras: (await api.cameras(r.id).catch(() => [])).filter((c) => c.uuid) })));
  const views = await api.views().catch(() => []);
  return { recorders: withCameras, views };
}

/**
 * A link to one thing chosen beforehand: a saved video ({type: 'clip'}, download) or an evidence pack
 * ({type: 'evidence'}, download), named in `what` ("the saved video Gate, 10:00 to 10:05").
 * @typedef {{ resource: { type: string, id: string }, permissions: string[], what: string }} FixedLink
 */

/**
 * @param {{ api: object, caps: object, orgId: string, now?: () => number, fixed?: FixedLink|null }} opts
 * @returns {Promise<boolean>} true when a link was made
 */
export async function newLinkDialog({ api, caps, orgId, now = Date.now, fixed = null }) {
  const choices = fixed ? {} : await loadChoices(api);
  const fields = linkFields({ caps, now, fixed, ...choices });
  const made = await formDialog({
    title: 'New guest link',
    intro: fixed ? `A link to download ${fixed.what}, without an account, until it ends or you withdraw it.`
      : 'Anyone with the link can open it, without an account, until it ends or you withdraw it.',
    fields: fields.nodes, submitLabel: 'Make link', busyText: 'Making…',
    submit: async () => {
      const read = fields.read();
      if (read.error) throw new Error(read.error);
      return api.createLink(orgId, read.body);
    },
  });
  if (!made) return false;
  await linkDialog({ title: 'Guest link made', text: 'Copy the link now: it is shown only this once. Send it to your guest yourself.', link: made.url, linkLabel: 'Guest link' });
  return true;
}
