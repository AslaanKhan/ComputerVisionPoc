// The Postgres view and tour repositories on PGlite: the shared list contract (versions included),
// then org isolation, row ids kept across saves, and what a read-only scope may do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createViewsPg } from '../src/repos/views.pg.js';
import { createToursPg } from '../src/repos/tours.pg.js';
import { viewsContract } from './contracts/views.contract.js';
import { toursContract } from './contracts/tours.contract.js';
import { contractFactory, entitlementsOf, openRepoWorld, withEntitlements } from './helpers/pg-repos.js';

const clock = (opts) => (opts.now ? { now: opts.now } : {});
viewsContract('Postgres', contractFactory((w, a, opts) => withEntitlements(createViewsPg({ db: w.t.db, ...clock(opts) })).forScope(w.scopeOf(a.org))));
toursContract('Postgres', contractFactory((w, a, opts) => createToursPg({ db: w.t.db, ...clock(opts) }).forScope(w.scopeOf(a.org))));

const view = (id, name, extra = {}) => ({ id, name, layout: 4, tiles: [{ nvrId: 'ab12cd34', cameraNo: 1 }, null, null, null], ...extra });

async function withTwoOrgs(fn) {
  const w = await openRepoWorld();
  try {
    const a = await w.makeOrg('org-a');
    const b = await w.makeOrg('org-b');
    await fn({ w, a, b, views: withEntitlements(createViewsPg({ db: w.t.db })) });
  } finally {
    await w.t.close();
  }
}

test('each org has its own views and its own version', () => withTwoOrgs(async ({ w, a, b, views }) => {
  // Arrange
  const asA = views.forScope(w.scopeOf(a.org));
  const asB = views.forScope(w.scopeOf(b.org));
  await asB.replace([view('shop', 'Theirs')]);

  // Act
  await asA.replace([view('shop', 'Mine')]);
  await asA.replace([]);

  // Assert
  assert.deepEqual([...await asA.list()], []);
  assert.equal(await asA.version(), 3);
  assert.deepEqual((await asB.list()).map((v) => v.name), ['Theirs']);
  assert.equal(await asB.version(), 2);
}));

test('a view keeps its row id across saves; preset and drawn shapes come back as saved', () => withTwoOrgs(async ({ w, a, views }) => {
  // Arrange
  const repo = views.forScope(w.scopeOf(a.org));
  const drawn = { cols: 2, rows: 2, cells: [{ x: 0, y: 0, w: 1, h: 2 }, { x: 1, y: 0, w: 1, h: 1 }, { x: 1, y: 1, w: 1, h: 1 }] };
  await repo.replace([view('one', 'One', { shape: '1+3' }), view('two', 'Two', { layout: 3, shape: drawn, tiles: [null, null, null] })]);
  const idOf = async (slug) => (await w.t.admin.query('select id from app.views where slug = $1', [slug])).rows[0].id;
  const before = await idOf('one');

  // Act
  await repo.replace([view('one', 'One renamed', { shape: '1+3' })]);

  // Assert
  assert.equal(await idOf('one'), before);
  const saved = await repo.list();
  assert.equal(saved[0].shape, '1+3');
  await repo.replace([view('two', 'Two', { layout: 3, shape: drawn, tiles: [null, null, null] })]);
  assert.deepEqual({ ...(await repo.list())[0].shape }, { ...drawn, cells: drawn.cells });
}));

test('a read-only scope reads its active org\'s views but cannot save', () => withTwoOrgs(async ({ w, a, views }) => {
  await views.forScope(w.scopeOf(a.org)).replace([view('shop', 'Shop')]);
  const reader = views.forScope(w.scopeOf(a.org, { readOnly: true }));
  assert.deepEqual((await reader.list()).map((v) => v.id), ['shop']);
  assert.equal(await reader.version(), 2);
  await assert.rejects(reader.replace([]), /write org/);
}));

test('a save that adds views past limit.views is refused LIMIT_REACHED and changes nothing', () => withTwoOrgs(async ({ w, a, b }) => {
  // Arrange: a plan of 2 views; org B's views do not count against A
  const views = createViewsPg({ db: w.t.db });
  await withEntitlements(views).forScope(w.scopeOf(b.org)).replace([view('x', 'X'), view('y', 'Y'), view('z', 'Z')]);
  const repo = views.forScope(w.scopeOf(a.org), { entitlements: entitlementsOf({ 'limit.views': 2 }) });
  await repo.replace([view('one', 'One'), view('two', 'Two')]);

  // Act
  const err = await repo.replace([view('one', 'One'), view('two', 'Two'), view('three', 'Three')], { ifMatch: 2 }).catch((e) => e);

  // Assert
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.deepEqual({ ...err.details }, { limit: 2, used: 2 });
  assert.deepEqual((await repo.list()).map((v) => v.id), ['one', 'two']);
  assert.equal(await repo.version(), 2, 'the refused save made no version');
}));

test('at the limit, a view can still be swapped for another, renamed or removed', () => withTwoOrgs(async ({ w, a }) => {
  const repo = createViewsPg({ db: w.t.db }).forScope(w.scopeOf(a.org), { entitlements: entitlementsOf({ 'limit.views': 2 }) });
  await repo.replace([view('one', 'One'), view('two', 'Two')]);
  await repo.replace([view('one', 'One renamed'), view('three', 'Three')]);
  assert.deepEqual((await repo.list()).map((v) => [v.id, v.name]), [['one', 'One renamed'], ['three', 'Three']]);
  await repo.replace([view('three', 'Three')]);
  assert.deepEqual((await repo.list()).map((v) => v.id), ['three']);
}));

test('a save that adds views needs the org\'s entitlements; one that adds none does not', () => withTwoOrgs(async ({ w, a }) => {
  const views = createViewsPg({ db: w.t.db });
  await views.forScope(w.scopeOf(a.org), { entitlements: entitlementsOf({ 'limit.views': 5 }) }).replace([view('one', 'One')]);
  const bare = views.forScope(w.scopeOf(a.org));
  await assert.rejects(bare.replace([view('one', 'One'), view('two', 'Two')]), /entitlements/);
  await bare.replace([view('one', 'Renamed')]);
  assert.equal((await bare.list())[0].name, 'Renamed');
}));

test('tours have no counted limit: adding one needs no entitlements', () => withTwoOrgs(async ({ w, a }) => {
  const tours = createToursPg({ db: w.t.db }).forScope(w.scopeOf(a.org));
  await tours.replace([{ id: 'night', name: 'Night', secs: 10, skipOffline: true, steps: [{ kind: 'view', id: 'all' }] }]);
  assert.deepEqual((await tours.list()).map((t) => t.id), ['night']);
}));
