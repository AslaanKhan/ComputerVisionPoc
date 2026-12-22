import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJsonRepositories, REPOSITORY_METHODS } from '../src/repos/index.js';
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
  files: { recorders: path.join(dir, 'nvrs.json'), views: path.join(dir, 'views.json'), tours: path.join(dir, 'tours.json') },
  logger: silent,
});

test('the old store modules hand out the JSON repositories (one implementation)', () => {
  assert.equal(createStore, createRecordersJson);
  assert.equal(createViewStore, createViewsJson);
  assert.equal(createTourStore, createToursJson);
});

test('createJsonRepositories builds every repository with its documented methods', async () => {
  await withDir(async (dir) => {
    // Act
    const repos = await build(dir);

    // Assert
    for (const [name, methods] of Object.entries(REPOSITORY_METHODS)) {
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
