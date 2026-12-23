/**
 * What may be done on one ticked place of the "give access" screen: a role or chosen actions, and its limits.
 * The place's own tick box and position are access-tree.js's.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { formDialog } from '../org/org-dialog.js';
import { uniqueId } from '../dialog-helpers.js';
import { actionsFor, actionsOf, toggleAction, whyNot } from './access-actions.js';
import { EVERYTHING, RUNS_THE_ORG, givesSomething, placeKey, placeWords } from './access-model.js';
import { limitFields } from './grant-fields.js';
import { conditionsText } from './share-model.js';

const CUSTOM = 'custom';

/** The roles to offer for a place, the one it has now included; Owner and Admin only for everything. Pure, for tests. */
export function rolesFor(row, { roles, giveable, isGroup }) {
  const wide = placeKey(row.resource) === EVERYTHING && !isGroup;
  const offered = giveable.filter((r) => givesSomething(r) && (wide || !RUNS_THE_ORG.has(r.key)));
  const current = roles.find((r) => r.id === row.what.roleId);
  return !current || offered.includes(current) ? offered : [current, ...offered];
}

/** What a newly ticked place starts with: the least that is useful. Pure, for tests. */
export function firstWhat(resource, env) {
  const offered = rolesFor({ resource, what: {} }, env);
  const wanted = resource.type === 'org' ? ['viewer'] : ['live_only', 'viewer'];
  const role = wanted.map((key) => offered.find((r) => r.key === key)).find(Boolean) ?? offered.at(-1);
  return role ? { roleId: role.id } : { actions: [] };
}

/** Can a place inside be given more than `cover`, the row above it, gives? Owner and Admin already do everything. Pure, for tests. */
export const canGiveMore = (cover, roles) => !RUNS_THE_ORG.has(roles.find((r) => r.id === cover.what.roleId)?.key);

/** What "Give more" starts with: what they already have there, so it is only ever added to. Pure, for tests. */
export function moreWhat(resource, cover, env) {
  if (cover.what.actions) {
    const here = new Set(actionsFor(resource.type).map((a) => a.key));
    return { actions: cover.what.actions.filter((key) => here.has(key)) };
  }
  return rolesFor({ resource, what: {} }, env).some((r) => r.id === cover.what.roleId) ? { roleId: cover.what.roleId } : firstWhat(resource, env);
}

function whatSelect(row, env, onChange) {
  const options = [...rolesFor(row, env).map((r) => [r.id, r.name]), [CUSTOM, 'Choose actions…']];
  const select = el('select', { className: 'org-select access-what', attrs: { 'aria-label': `What they can do on ${placeWords(row.resource)}` } },
    options.map(([value, text]) => el('option', { text, attrs: { value } })));
  select.value = row.what.roleId ?? CUSTOM;
  select.addEventListener('change', () => {
    const role = env.roles.find((r) => r.id === row.what.roleId);
    // Choosing actions starts from what the role gave, without what cannot be given.
    const start = () => actionsOf(role?.permissions ?? [], row.resource.type).filter((key) => !whyNot(actionsFor('org').find((a) => a.key === key), env.can));
    onChange(select.value === CUSTOM ? { actions: start() } : { roleId: select.value });
  });
  return select;
}

/** Tick boxes for the actions; ticking keeps the boxes in place, so the keyboard stays where it was. */
function actionBoxes(row, env, onChange) {
  let keys = row.what.actions;
  const boxes = actionsFor(row.resource.type).map((action) => {
    const why = whyNot(action, env.can);
    const id = uniqueId('access-do');
    const box = el('input', { attrs: { type: 'checkbox', id, value: action.key } });
    box.disabled = Boolean(why);
    box.addEventListener('change', () => {
      keys = toggleAction(keys, action.key, box.checked);
      sync();
      onChange({ actions: keys });
    });
    return { key: action.key, box, node: el('label', { className: 'check access-action', attrs: { for: id } },
      [box, el('span', { text: action.label }), why ? el('span', { className: 'org-perm-why', text: why }) : null]) };
  });
  const sync = () => boxes.forEach((b) => { b.box.checked = keys.includes(b.key); });
  sync();
  return el('div', { className: 'access-actions', attrs: { role: 'group', 'aria-label': `Actions on ${placeWords(row.resource)}` } }, boxes.map((b) => b.node));
}

/** The limits form of one place; → what was typed (limitsAfter keeps what is locked) and whether it is for every ticked place, or null. */
async function askLimits(row, { caps, timezone }) {
  const form = limitFields({ caps, grant: row.limits, timezone });
  const id = uniqueId('access-all');
  const all = el('input', { attrs: { type: 'checkbox', id } });
  return formDialog({
    title: `Limits on ${placeWords(row.resource)}`,
    fields: [...form.nodes, el('label', { className: 'check', attrs: { for: id } }, [all, el('span', { text: 'Use these limits for every ticked place' })])],
    submitLabel: 'Set limits',
    submit: async () => {
      const read = form.read();
      if (read.error) throw new Error(read.error);
      return { value: read.value, everywhere: all.checked };
    },
  });
}

/**
 * The controls of a ticked place.
 * @param {object} row @param {object} env { roles, giveable, isGroup, can, caps, timezone }
 * @param {{ onWhat: (what: object, redraw: boolean) => void, onLimits: (value: object, everywhere: boolean) => void }} on
 * @returns {{ head: Node, more: Node|null, what: HTMLElement, limits: HTMLElement }}
 */
export function rowControls(row, env, { onWhat, onLimits }) {
  const what = whatSelect(row, env, (next) => onWhat(next, true));
  const words = conditionsText(row.limits).join(' · ');
  const limits = el('button', { className: 'btn btn-sm btn-quiet access-limits', attrs: { type: 'button', 'aria-label': `Limits on ${placeWords(row.resource)}${words ? `: ${words}` : ''}` },
    on: { click: async () => {
      const answer = await askLimits(row, env);
      if (answer) onLimits(answer.value, answer.everywhere);
    } } }, [icon('clock', { size: 14 }), el('span', { text: words || 'Limits…' })]);
  return { head: el('div', { className: 'access-set' }, [what, limits]), what, limits,
    more: row.what.actions ? actionBoxes(row, env, (next) => onWhat(next, false)) : null };
}
