// The Postgres bookmark, export-note (clip) and evidence repositories on PGlite: the shared contract
// suites, then org isolation (row-level security) and what only Postgres does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBookmarksPg } from '../src/repos/bookmarks.pg.js';
import { createClipsPg } from '../src/repos/clips.pg.js';
import { createEvidencePg } from '../src/repos/evidence.pg.js';
import { bookmarksContract } from './contracts/bookmarks.contract.js';
import { exportNotesContract } from './contracts/export-notes.contract.js';
import { evidenceContract } from './contracts/evidence.contract.js';
import { contractFactory, openRepoWorld } from './helpers/pg-repos.js';

const silent = { warn() {} };
/** The recorders the contract suites point at. */
const seedRecorders = async (w, a) => {
  for (const id of ['ab12cd34', '00000000']) await w.seedRecorder(a.org, a.site, id);
};

bookmarksContract('Postgres', contractFactory(
  (w, a, opts) => createBookmarksPg({ db: w.t.db, ...(opts.now ? { now: opts.now } : {}) }).forScope(w.scopeOf(a.org)),
  seedRecorders,
));
exportNotesContract('Postgres', contractFactory(
  (w, a) => createClipsPg({ db: w.t.db, logger: silent }).forScope(w.scopeOf(a.org)),
  seedRecorders,
));
evidenceContract('Postgres', contractFactory((w, a) => createEvidencePg({ db: w.t.db }).forScope(w.scopeOf(a.org))));

const CLIP = 'rec_bbbb0001_101_20261221T100000_abc123';
const note = { cameraNo: 1, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00', recorderName: 'Theirs' };
const pack = (id) => ({ id, clipId: CLIP, nvrId: 'bbbb0001', cameraNo: 1, stamp: '20261221T100000', state: 'done', step: '',
  watermark: false, exportedBy: 'Officer', createdAt: 1, finishedAt: 2, size: 10, files: [], error: '' });
const PACK = 'ev_20261221T100000_bbbb0001';

/** Org B with a recorder, a bookmark, a clip note and an evidence pack; then fn with org A's repositories. */
async function withTwoOrgs(fn) {
  const w = await openRepoWorld();
  try {
    const a = await w.makeOrg('org-a');
    const b = await w.makeOrg('org-b');
    await w.seedRecorder(b.org, b.site, 'bbbb0001');
    const repos = (org) => ({
      bookmarks: createBookmarksPg({ db: w.t.db }).forScope(w.scopeOf(org)),
      clips: createClipsPg({ db: w.t.db, logger: silent }).forScope(w.scopeOf(org)),
      evidence: createEvidencePg({ db: w.t.db }).forScope(w.scopeOf(org)),
    });
    const theirs = repos(b.org);
    const mark = await theirs.bookmarks.add({ nvrId: 'bbbb0001', cameraNo: 1, start: '2026-12-21T10:00:00', note: 'theirs' });
    assert.equal(await theirs.clips.note(CLIP, note), true);
    await theirs.evidence.save(pack(PACK));
    await fn({ w, mine: repos(a.org), theirs, mark });
  } finally {
    await w.t.close();
  }
}

test('org A never sees or changes org B\'s bookmarks', () => withTwoOrgs(async ({ mine, theirs, mark }) => {
  assert.equal(await mine.bookmarks.get(mark.id), null);
  assert.equal(await mine.bookmarks.count(), 0);
  assert.deepEqual([...await mine.bookmarks.list({ nvrId: 'bbbb0001' })], []);
  await assert.rejects(mine.bookmarks.update(mark.id, { note: 'taken' }), (err) => err.code === 'NOT_FOUND');
  assert.equal(await mine.bookmarks.remove(mark.id), false);
  await assert.rejects(mine.bookmarks.add({ nvrId: 'bbbb0001', cameraNo: 1, start: '2026-12-21T10:00:00', note: '' }), (err) => err.code === 'NOT_FOUND');
  assert.equal((await theirs.bookmarks.get(mark.id)).note, 'theirs');
}));

test('org A never reads, overwrites or forgets org B\'s clip notes', () => withTwoOrgs(async ({ mine, theirs }) => {
  assert.equal(await mine.clips.read(CLIP), null);
  assert.equal(await mine.clips.note(CLIP, { ...note, recorderName: 'Mine' }), false);
  await mine.clips.forget(CLIP);
  assert.equal(await mine.clips.prune(async () => false), 0);
  assert.equal((await theirs.clips.read(CLIP)).recorderName, 'Theirs');
}));

test('org A never loads, overwrites or removes org B\'s evidence packs', () => withTwoOrgs(async ({ mine, theirs }) => {
  assert.deepEqual(await mine.evidence.loadAll(), []);
  await assert.rejects(mine.evidence.save({ ...pack(PACK), state: 'failed' }));
  await mine.evidence.remove(PACK);
  assert.equal((await theirs.evidence.loadAll())[0].state, 'done');
}));

test('a clip note points the clip at its recorder; pruning marks the clip deleted', () => withTwoOrgs(async ({ w, theirs }) => {
  const row = async () => (await w.t.admin.query('select recorder_id, recorder_public_id, kind, deleted_at from app.clips where id = $1', [CLIP])).rows[0];
  assert.ok((await row()).recorder_id);
  assert.equal((await row()).kind, 'export');
  assert.equal(await theirs.clips.prune(async () => false), 1);
  assert.ok((await row()).deleted_at);
  assert.equal(await theirs.clips.read(CLIP), null);
}));

test('an evidence record without some fields, and with new ones, reads back exactly', () => withTwoOrgs(async ({ theirs }) => {
  const { size: _size, step: _step, ...rest } = pack('ev_20261221T110000_bbbb0002');
  const odd = { ...rest, createdAt: 'not a number', extraNote: { kept: true } };
  await theirs.evidence.save(odd);
  const back = (await theirs.evidence.loadAll()).find((r) => r.id === odd.id);
  assert.deepEqual(back, odd);
}));
