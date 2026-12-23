import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { missingIn, problemsIn } from '../scripts/stage-check.js';

test('an installer never holds saved data, keys, SDKs or AI models', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-stage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = async (name, text = 'x') => { const file = path.join(dir, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text); };
  await put('viewer/src/server.js');
  await put('viewer/public/vendor/jsqr/jsQR.js');
  assert.deepEqual(problemsIn(dir), []);
  await put('viewer/data/nvrs.json');
  await put('viewer/public/vendor/faces/a.bin');
  await put('viewer/src/x.js', `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(64)}`);
  const found = problemsIn(dir).join('\n');
  ['viewer/data', 'viewer/data/nvrs.json', 'viewer/public/vendor/faces/a.bin', 'viewer/src/x.js'].forEach((name) => assert.ok(found.includes(name), name));
});

test('a program file that did not reach the installer is noticed', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-stage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['a/src/x.js', 'a/node_modules/zod/index.js', 'a/node_modules/zod/README.md', 'b/src/x.js']) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), 'x');
  }
  assert.deepEqual(missingIn(path.join(dir, 'a'), path.join(dir, 'b')), ['node_modules/zod/index.js']);
});
