// The atomic JSON write of the repositories: a private temp file, a rename that rides out Windows'
// brief locks, and no temp file left behind when anything fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../src/repos/json-file.js';

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'json-file-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const errorWith = (code) => Object.assign(new Error(code), { code });
const noSleep = async () => {};
/** The real fs with `overrides` in place of some of its calls. */
const fsWith = (overrides) => ({ ...fs, ...overrides });

test('writes pretty JSON and leaves no temp file', async (t) => {
  // Arrange
  const dir = await tempDir(t);
  const file = path.join(dir, 'a', 'list.json');

  // Act
  await writeJsonAtomic(file, [{ id: 1 }]);

  // Assert
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), [{ id: 1 }]);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['list.json']);
});

test('the file is private to the app (mode 600) where the platform has modes', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'list.json');
  await writeJsonAtomic(file, []);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('a rename refused for a moment (Windows EPERM, EBUSY) is tried again', async (t) => {
  // Arrange
  const dir = await tempDir(t);
  const file = path.join(dir, 'list.json');
  const codes = ['EPERM', 'EBUSY'];
  let tries = 0;
  const fsImpl = fsWith({ rename: async (a, b) => { tries += 1; if (codes.length) throw errorWith(codes.shift()); return fs.rename(a, b); } });

  // Act
  await writeJsonAtomic(file, [2], { fsImpl, sleep: noSleep });

  // Assert
  assert.equal(tries, 3);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), [2]);
  assert.deepEqual(await fs.readdir(dir), ['list.json']);
});

test('a rename that keeps failing gives up, keeps the old file and removes the temp file', async (t) => {
  // Arrange
  const dir = await tempDir(t);
  const file = path.join(dir, 'list.json');
  await fs.writeFile(file, '["old"]');
  let tries = 0;
  const fsImpl = fsWith({ rename: async () => { tries += 1; throw errorWith('EPERM'); } });

  // Act / Assert
  await assert.rejects(writeJsonAtomic(file, ['new'], { fsImpl, sleep: noSleep }), { code: 'EPERM' });
  assert.ok(tries > 1 && tries <= 10, `tried ${tries} times`);
  assert.equal(await fs.readFile(file, 'utf8'), '["old"]');
  assert.deepEqual(await fs.readdir(dir), ['list.json']);
});

test('any other rename failure is not retried, and the temp file is removed', async (t) => {
  const dir = await tempDir(t);
  let tries = 0;
  const fsImpl = fsWith({ rename: async () => { tries += 1; throw errorWith('EXDEV'); } });
  await assert.rejects(writeJsonAtomic(path.join(dir, 'list.json'), [], { fsImpl, sleep: noSleep }), { code: 'EXDEV' });
  assert.equal(tries, 1);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('a write that fails half way removes its temp file', async (t) => {
  // Arrange: the disk fills up after part of the file is written.
  const dir = await tempDir(t);
  const fsImpl = fsWith({ writeFile: async (p, text, opts) => { await fs.writeFile(p, text.slice(0, 3), opts); throw errorWith('ENOSPC'); } });

  // Act / Assert
  await assert.rejects(writeJsonAtomic(path.join(dir, 'list.json'), [1, 2, 3], { fsImpl, sleep: noSleep }), { code: 'ENOSPC' });
  assert.deepEqual(await fs.readdir(dir), []);
});

test('a temp file is always new: a stale one is never written through', async (t) => {
  // Arrange: what a crash could leave, under every name this process might pick.
  const dir = await tempDir(t);
  const file = path.join(dir, 'list.json');
  const seen = [];
  const fsImpl = fsWith({ writeFile: async (p, text, opts) => { seen.push({ p, flag: opts.flag, mode: opts.mode }); return fs.writeFile(p, text, opts); } });

  // Act
  await writeJsonAtomic(file, [1], { fsImpl });
  await writeJsonAtomic(file, [2], { fsImpl });

  // Assert
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].p, seen[1].p, 'a fresh name each time');
  assert.ok(seen.every((s) => s.flag === 'wx' && s.mode === 0o600), 'created new, mode 600');
});

test('compact JSON on request, and folders made with the given mode', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'private', 'x.json');
  await writeJsonAtomic(file, { a: [1] }, { pretty: false, dirMode: 0o700 });
  assert.equal(await fs.readFile(file, 'utf8'), '{"a":[1]}');
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
});

test('evidence records: loading removes temp files a crash left, old and new style', async (t) => {
  const { createEvidenceRecordsJson } = await import('../src/repos/evidence.json.js');
  const dir = await tempDir(t);
  const id = 'ev_20261221T100000_ab12cd34';
  await fs.writeFile(path.join(dir, `${id}.json.tmp`), '{');
  await fs.writeFile(path.join(dir, `${id}.json.4242.0123456789ab.tmp`), '{');
  const repo = createEvidenceRecordsJson({ dir });
  await repo.save({ id, state: 'done' });
  assert.deepEqual(await repo.loadAll(), [{ id, state: 'done' }]);
  assert.deepEqual(await fs.readdir(dir), [`${id}.json`]);
});
