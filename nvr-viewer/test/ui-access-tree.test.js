// The places of the "give access" screen: what is inside a ticked place shows as included, and can still be given more.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import { accessTree } from '../public/js/share/access-tree.js';
import { coveredBy, invitationBody } from '../public/js/share/access-model.js';
import { canGiveMore, moreWhat } from '../public/js/share/access-row.js';
import { ORG_ROLES } from '../src/policy/roles.js';

const ROLES = Object.values(ORG_ROLES).map((r) => ({ id: `r-${r.key}`, key: r.key, name: r.name, permissions: [...r.perms] }));
const CAN = { entitled: null, mine: null };
const ENV = { roles: ROLES, giveable: ROLES, can: CAN, caps: { feature: () => true }, timezone: 'UTC' };
const PLACES = {
  sites: [{ id: 's1', name: 'Main' }, { id: 's2', name: 'Shop' }],
  recorders: [{ id: 'r1', name: 'NVR', siteId: 's1' }],
  cameras: [{ id: 'c1', name: 'Gate', cameraNo: 1, recorderId: 'r1' }],
};

let restore;
before(() => { restore = installFakeDom(); });
after(() => restore?.());

function makeTree() {
  let rows = new Map();
  const tree = accessTree({ org: { id: 'o1', name: 'Acme' }, places: PLACES, env: ENV, onChange: (next) => { rows = next; } });
  tree.set(rows);
  const all = () => tree.node.descendants();
  const box = (key) => all().find((n) => n.getAttribute('data-place') === key);
  return {
    rows: () => rows,
    set: (...args) => tree.set(...args),
    /** 'on' ticked, 'included' ticked and greyed, 'off' */
    state: (key) => (box(key).disabled ? 'included' : box(key).checked ? 'on' : 'off'),
    tick: (key, on = true) => { box(key).checked = on; box(key).dispatch('change'); },
    more: (name) => all().find((n) => n.getAttribute('aria-label') === `Give more on ${name}`),
  };
}

test('ticking everything shows every place as included, and saves only the one row', () => {
  const t = makeTree();
  t.tick('org');
  for (const key of ['site:s1', 'site:s2', 'recorder:r1', 'camera:c1']) assert.equal(t.state(key), 'included', key);
  assert.deepEqual([...t.rows().keys()], ['org']);
  assert.deepEqual(invitationBody(t.rows(), CAN), { roleId: 'r-viewer', access: [] });

  t.tick('org', false);
  for (const key of ['site:s1', 'site:s2', 'recorder:r1', 'camera:c1']) assert.equal(t.state(key), 'off', key);
  assert.equal(t.rows().size, 0);
});

test('ticking a site includes only what is inside it', () => {
  const t = makeTree();
  t.tick('site:s1');
  assert.deepEqual(['org', 'site:s1', 'site:s2', 'recorder:r1', 'camera:c1'].map(t.state), ['off', 'on', 'off', 'included', 'included']);
});

test('give more on an included place: it gets its own row, and unticking it goes back to included', () => {
  const t = makeTree();
  t.tick('org');
  t.more('Main').click();
  assert.equal(t.state('site:s1'), 'on');
  assert.deepEqual(t.rows().get('site:s1').what, { roleId: 'r-viewer' }, 'starts from what they already have');
  t.tick('site:s1', false);
  assert.equal(t.state('site:s1'), 'included');
  assert.deepEqual([...t.rows().keys()], ['org']);
});

test('a place ticked before "everything" keeps its own role', () => {
  const t = makeTree();
  t.tick('camera:c1');
  const own = t.rows().get('camera:c1');
  t.tick('org');
  assert.equal(t.state('camera:c1'), 'on');
  assert.equal(t.rows().get('camera:c1'), own);
});

test('Owner and Admin already do everything: nothing more to give', () => {
  const t = makeTree();
  t.set(new Map([['org', { resource: { type: 'org', id: 'o1', name: null }, what: { roleId: 'r-admin' }, limits: {} }]]));
  assert.equal(t.state('site:s1'), 'included');
  assert.equal(t.more('Main'), undefined);
  assert.equal(canGiveMore({ what: { roleId: 'r-viewer' } }, ROLES), true);
});

test('the nearest ticked place above counts; chosen actions carry over only where they work', () => {
  const site = { what: { roleId: 'r-viewer' } };
  const rows = new Map([['org', { what: { roleId: 'r-admin' } }], ['site:s1', site]]);
  assert.equal(coveredBy(rows, ['recorder:r1', 'site:s1', 'org']), site);
  assert.equal(coveredBy(rows, []), null);
  const camera = { type: 'camera', id: 'c1', name: 'Gate' };
  assert.deepEqual(moreWhat(camera, { what: { actions: ['live', 'no-such-action'] } }, ENV), { actions: ['live'] });
  assert.deepEqual(moreWhat(camera, { what: { roleId: 'r-admin' } }, ENV), { roleId: 'r-live_only' });
});
