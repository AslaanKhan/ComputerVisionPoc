import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJsonRepositories, OPENED_ON_DEMAND, REPOSITORY_METHODS } from '../src/repos/index.js';
import * as repos from '../src/repos/index.js';
import { createBookmarkStore } from '../src/bookmarks/store.js';
import { createExportNotes } from '../src/clips/export-notes.js';
import { createBackupStore } from '../src/settings-change/backup-store.js';
import { createAlertSettings } from '../src/alerts/alert-settings.js';
import { createRecordersJson } from '../src/repos/recorders.json.js';
import { createViewsJson } from '../src/repos/views.json.js';
import { createToursJson } from '../src/repos/tours.json.js';
import { createStore } from '../src/store.js';
import { createViewStore } from '../src/views.js';
import { createTourStore } from '../src/tours.js';

const silent = { info() {}, warn() {}, error() {} };

async function withDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-repos-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Every repository named in REPOSITORY_METHODS, built on files in `dir`. */
const build = (dir) => createJsonRepositories({
  files: {
    recorders: path.join(dir, 'nvrs.json'), views: path.join(dir, 'views.json'), tours: path.join(dir, 'tours.json'),
    bookmarks: path.join(dir, 'bookmarks.json'), exportNotesDir: path.join(dir, 'evidence', 'export-notes'),
    evidenceDir: path.join(dir, 'evidence'), settingsBackupsDir: path.join(dir, 'settings-backups'),
  },
  logger: silent,
});

test('the old store modules hand out the JSON repositories (one implementation)', () => {
  assert.equal(createStore, createRecordersJson);
  assert.equal(createViewStore, createViewsJson);
  assert.equal(createTourStore, createToursJson);
  assert.equal(createBookmarkStore, repos.createBookmarksJson);
  assert.equal(createExportNotes, repos.createExportNotesJson);
  assert.equal(createBackupStore, repos.createSettingsBackupsJson);
  assert.equal(createAlertSettings, repos.createLiveAlertsJson);
});

test('createJsonRepositories builds every repository with its documented methods', async () => {
  await withDir(async (dir) => {
    // Act
    const repos = await build(dir);

    // Assert
    for (const [name, methods] of Object.entries(REPOSITORY_METHODS).filter(([n]) => !OPENED_ON_DEMAND.includes(n))) {
      assert.ok(repos[name], `missing repository ${name}`);
      for (const m of methods) assert.equal(typeof repos[name][m], 'function', `${name}.${m}`);
    }
  });
});

test('a JSON repository built again reads what was saved', async () => {
  await withDir(async (dir) => {
    // Arrange
    const repos = await build(dir);

    // Act
    const added = await repos.recorders.add({ name: 'A', host: '10.0.0.2', username: 'u', password: 'p' });
    const again = await build(dir);

    // Assert
    assert.equal(again.recorders.get(added.id)?.name, 'A');
  });
});

test('repositories opened on demand still offer their documented methods', async () => {
  await withDir(async (dir) => {
    // Act
    const liveAlerts = await repos.createLiveAlertsJson(path.join(dir, 'live-alerts.json'));

    // Assert
    assert.deepEqual([...OPENED_ON_DEMAND], ['liveAlerts']);
    for (const m of REPOSITORY_METHODS.liveAlerts) assert.equal(typeof liveAlerts[m], 'function', m);
  });
});

test('every repository has a contract suite in test/contracts', async () => {
  // Arrange
  const { readdir } = await import('node:fs/promises');
  const files = new Set(await readdir(new URL('./contracts/', import.meta.url)));
  const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

  // Act
  const missing = Object.keys(REPOSITORY_METHODS).filter((name) => !files.has(`${kebab(name)}.contract.js`));

  // Assert
  assert.deepEqual(missing, []);
});

test('createPgRepositories builds every Postgres repository; bindScope binds each to one scope', async () => {
  const { entitlementsOf, openRepoWorld } = await import('./helpers/pg-repos.js');
  const w = await openRepoWorld();
  try {
    // Arrange
    const a = await w.makeOrg('org-a');
    const roots = repos.createPgRepositories({ db: w.t.db, system: w.t.systemFor('src/repos/recorders.pg.js'), orgKeys: w.orgKeys, logger: silent });

    // Act
    const bound = repos.bindScope(roots, w.scopeOf(a.org), { entitlements: entitlementsOf({ 'limit.recorders': 1 }) });

    // Assert
    for (const [name, methods] of Object.entries(REPOSITORY_METHODS)) {
      for (const m of methods.filter((x) => !['forScope', 'byDevice', 'getByPublicId', 'allForKeySync', 'allForScheduler'].includes(x))) {
        assert.equal(typeof bound[name][m], 'function', `${name}.${m}`);
      }
    }
    for (const m of ['byDevice', 'getByPublicId', 'allForKeySync', 'allForScheduler', 'onWrite']) assert.equal(typeof roots.recorders[m], 'function', m);
    let told = 0;
    roots.recorders.onWrite(() => { told += 1; });
    const added = await bound.recorders.add({ name: 'A', vendor: 'hikvision', host: '10.0.0.2', username: 'u', password: 'p' });
    await assert.rejects(bound.recorders.add({ name: 'B', vendor: 'hikvision', host: '10.0.0.3', username: 'u', password: 'p' }),
      (err) => err.code === 'LIMIT_REACHED', 'the entitlements given to bindScope reach the repositories');
    assert.equal((await bound.recorders.get(added.id)).name, 'A');
    assert.equal(told, 1, 'a write through a bound copy tells the root\'s listeners (the ISUP key sync)');
    await repos.bindScope(roots, w.scopeOf(a.org)).recorders.remove(added.id);
    assert.equal(told, 2);
    const json = { list: () => [] };
    assert.equal(repos.bindScope({ json }, w.scopeOf(a.org)).json, json);
  } finally {
    await w.t.close();
  }
});
