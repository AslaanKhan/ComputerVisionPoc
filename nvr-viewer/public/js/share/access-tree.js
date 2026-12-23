/**
 * The places of the "give access" screen: everything, each site, its recorders and their cameras, each with
 * a tick box and, once ticked, what they can do there (access-row.js). Places inside a ticked one show as
 * included: ticked and greyed, with "Give more" for a different role on just that place. A place is drawn once and only its
 * controls change, so focus and scrolling stay where they were.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { uniqueId } from '../dialog-helpers.js';
import { coveredBy, limitEach, placeKey, withRow, withoutRow, EVERYTHING } from './access-model.js';
import { canGiveMore, firstWhat, moreWhat, rowControls } from './access-row.js';

/** Up to this many cameras everything starts open; above it, only what is ticked. */
const OPEN_UP_TO = 40;
const ICONS = Object.freeze({ org: 'users', site: 'map-pin', recorder: 'hard-drives', camera: 'video-camera' });

/**
 * The places as a tree: [{ resource, hint, children }]. Recorders of a site that is not listed stand on their
 * own. Pure, for tests. @param {{ sites: object[], recorders: object[], cameras: object[] }} places
 */
export function placeTree({ sites, recorders, cameras }) {
  const node = (type, x, children = [], hint = '') => ({ resource: { type, id: x.id, name: x.name || (type === 'camera' ? `Camera ${x.cameraNo}` : type) }, hint, children });
  const recorderNode = (r) => {
    const own = cameras.filter((c) => c.recorderId === r.id);
    return node('recorder', r, own.map((c) => node('camera', c)), `${own.length} ${own.length === 1 ? 'camera' : 'cameras'}`);
  };
  const listed = new Set(sites.map((s) => s.id));
  return [...sites.map((s) => node('site', s, recorders.filter((r) => r.siteId === s.id).map(recorderNode), 'site')),
    ...recorders.filter((r) => !listed.has(r.siteId)).map(recorderNode)];
}

/**
 * @param {{ org: { id: string, name: string }, places: object, env: object, onChange: (rows: Map<string, object>) => void }} opts
 *   env: see access-row.js
 * @returns {{ node: HTMLElement, set: (rows: Map<string, object>, opts?: { isGroup?: boolean, everythingWhy?: string }) => void }}
 */
export function accessTree({ org, places, env, onChange }) {
  let rows = new Map();
  let who = { isGroup: false, everythingWhy: '' };
  const nodes = new Map();
  const tree = placeTree(places);
  const everything = { type: 'org', id: org.id, name: null };

  const change = (next, redraw = [...next.keys()]) => {
    rows = next;
    redraw.forEach((key) => nodes.get(key)?.draw());
    onChange(rows);
  };

  /** One place: its line, its controls and, inside it, its children. */
  function placeNode({ resource, hint = '', children = [] }, above, label = resource.name) {
    const key = placeKey(resource);
    const id = uniqueId('access-place');
    const box = el('input', { attrs: { type: 'checkbox', id, 'data-place': key } });
    const why = el('span', { className: 'org-perm-why' });
    const included = el('span', { className: 'muted access-included', text: 'Included' });
    const slot = el('div', { className: 'access-slot' });
    const more = el('div', { className: 'access-more' });
    const inside = children.length ? el('ul', { className: 'access-list' }, children.map((c) => placeNode(c, [key, ...above]).node)) : null;
    const toggle = inside ? el('button', { className: 'icon-btn access-toggle', attrs: { type: 'button', 'aria-label': `What is in ${label}` },
      on: { click: () => open(inside.hidden) } }) : el('span', { className: 'access-toggle' });
    const open = (on) => {
      if (!inside) return;
      inside.hidden = !on;
      toggle.setAttribute('aria-expanded', String(on));
      toggle.replaceChildren(icon(on ? 'caret-down' : 'caret-right', { size: 14 }));
    };
    const draw = (focus) => {
      const row = rows.get(key);
      const locked = key === EVERYTHING ? who.everythingWhy : '';
      const cover = row ? null : coveredBy(rows, above);
      box.checked = Boolean(row ?? cover);
      box.disabled = Boolean(locked || cover);
      why.textContent = locked;
      included.hidden = !cover;
      const controls = row && !locked ? rowControls(row, { ...env, isGroup: who.isGroup }, {
        onWhat: (what, redraw) => { change(withRow(rows, { ...rows.get(key), what }), keysIn(key)); if (redraw) draw('what'); },
        onLimits: (value, everywhere) => {
          const others = everywhere ? [who.everythingWhy ? EVERYTHING : null] : [...rows.keys()].filter((k) => k !== key);
          change(limitEach(rows, value, (f) => env.caps.feature(f), others));
          nodes.get(key).draw('limits');
        },
      }) : null;
      slot.replaceChildren(...(controls ? [controls.head] : cover && canGiveMore(cover, env.roles) ? [giveMore(cover)] : []));
      more.replaceChildren(...(controls?.more ? [controls.more] : []));
      if (focus) controls?.[focus]?.focus();
    };
    const giveMore = (cover) => el('button', { className: 'btn btn-sm btn-quiet access-give-more', text: 'Give more',
      attrs: { type: 'button', 'aria-label': `Give more on ${label}` },
      on: { click: () => {
        change(withRow(rows, { resource, what: moreWhat(resource, cover, { ...env, isGroup: who.isGroup }), limits: {} }), keysIn(key));
        draw('what');
      } } });
    box.addEventListener('change', () => {
      change(box.checked ? withRow(rows, { resource, what: firstWhat(resource, { ...env, isGroup: who.isGroup }), limits: {} }) : withoutRow(rows, key), [key, ...keysIn(key)]);
    });
    const node = el('li', { className: 'access-node' }, [
      el('div', { className: 'access-row' }, [toggle,
        el('label', { className: 'check access-place', attrs: { for: id } }, [box, icon(ICONS[resource.type], { size: 14 }),
          el('span', { className: 'access-name', text: label }), hint ? el('span', { className: 'muted access-hint', text: hint }) : null, why, included]), slot]),
      more, inside]);
    nodes.set(key, { node, draw, open, label: String(label).toLowerCase(), inside: children.map((c) => placeKey(c.resource)) });
    return { node };
  }

  const keysUnder = (key) => nodes.get(key).inside.flatMap((k) => [k, ...keysUnder(k)]);
  /** Every place inside this one; for "everything", all of them. */
  const keysIn = (key) => (key === EVERYTHING ? [...nodes.keys()].filter((k) => k !== EVERYTHING) : keysUnder(key));
  const top = tree.map((t) => placeNode(t, [EVERYTHING]).node);
  const all = placeNode({ resource: everything }, [], `Everything in ${org.name}`).node;
  const extra = el('ul', { className: 'access-list' });
  const opensAll = places.cameras.length <= OPEN_UP_TO;
  const openAsTicked = () => [...nodes].forEach(([key, n]) => n.open(opensAll || keysUnder(key).some((k) => rows.has(k))));

  const none = el('p', { className: 'muted access-none', text: 'Nothing has that name.' });
  none.hidden = true;
  function filter(text) {
    const want = text.trim().toLowerCase();
    const hit = (key) => nodes.get(key).label.includes(want);
    let shown = 0;
    const show = (key, above) => {
      const inside = keysUnder(key).some(hit);
      const visible = above || hit(key) || inside;
      nodes.get(key).node.hidden = !visible;
      if (visible) shown += 1;
      if (want && inside) nodes.get(key).open(true);
      nodes.get(key).inside.forEach((k) => show(k, above || hit(key)));
    };
    tree.forEach((t) => show(placeKey(t.resource), !want));
    none.hidden = shown > 0 || !want;
    if (!want) openAsTicked();
  }
  const find = el('input', { className: 'access-find', attrs: { type: 'search', name: 'access-find', placeholder: 'Find a camera or recorder', 'aria-label': 'Find a camera, recorder or site', autocomplete: 'off' } });
  find.addEventListener('input', () => filter(find.value ?? ''));
  // Enter in the search box must not send the form.
  find.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

  return {
    node: el('div', { className: 'access-places' }, [
      places.cameras.length + places.recorders.length > 8 ? find : null,
      el('div', { className: 'access-scroll' }, [el('ul', { className: 'access-list', attrs: { 'aria-label': 'Places' } }, [all, ...top]), none, extra]),
    ]),
    set(next, { isGroup = false, everythingWhy = '' } = {}) {
      rows = next;
      who = { isGroup, everythingWhy };
      // Places they have access to that are not in the list (a camera the recorder stopped listing).
      const known = new Set([EVERYTHING, ...tree.flatMap((t) => [placeKey(t.resource), ...keysUnder(placeKey(t.resource))])]);
      [...nodes.keys()].filter((k) => !known.has(k)).forEach((k) => nodes.delete(k));
      extra.replaceChildren(...[...rows.values()].filter((r) => !known.has(placeKey(r.resource)))
        .map((r) => placeNode({ resource: r.resource, hint: 'not in the list now' }, [EVERYTHING], r.resource.name ?? 'A place that is no longer here').node));
      nodes.forEach((n) => n.draw());
      openAsTicked();
    },
  };
}
