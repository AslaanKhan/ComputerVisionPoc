// The pg driver (src/db/pool.js), against a fake pg.Pool: no server and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPgDriver, poolSizeFromEnv, readUrlFile } from '../src/db/pool.js';

/** A stand-in for pg.Pool that records what it is asked to do. */
function fakePoolClass({ failOn } = {}) {
  const log = [];
  class FakePool {
    constructor(config) { this.config = config; FakePool.instance = this; this.handlers = {}; }
    on(event, handler) { this.handlers[event] = handler; return this; }
    async query(config) { log.push(['pool', config]); return { rows: [{ ok: 1 }], rowCount: 1 }; }
    async connect() {
      const client = {
        query: async (config) => {
          const text = typeof config === 'string' ? config : config.text;
          log.push(['client', config]);
          if (failOn && text === failOn) throw new Error('fail');
          return { rows: [], rowCount: 0 };
        },
        release: (err) => log.push(['release', err ? 'destroy' : 'reuse']),
      };
      return client;
    }
    async end() { log.push(['end']); }
  }
  return { FakePool, log };
}

test('the pool is built from the URL with the spec settings, and logs idle-client errors', () => {
  const { FakePool } = fakePoolClass();
  const errors = [];
  createPgDriver({ connectionString: 'postgres://u:secret@h/db', max: 7, Pool: FakePool, log: { error: (m) => errors.push(m) } });
  const { config } = FakePool.instance;
  assert.equal(config.connectionString, 'postgres://u:secret@h/db');
  assert.equal(config.max, 7);
  assert.equal(config.idleTimeoutMillis, 30_000);
  assert.equal(config.application_name, 'nvr-viewer');
  FakePool.instance.handlers.error(new Error('terminated by admin'));
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0], /secret/);
});

test('every query uses the extended protocol, so one call can never run two statements', async () => {
  const { FakePool, log } = fakePoolClass();
  const driver = createPgDriver({ connectionString: 'postgres://x', Pool: FakePool });
  const r = await driver.query('select 1');
  assert.deepEqual(r, { rows: [{ ok: 1 }], rowCount: 1 });
  assert.deepEqual(log[0], ['pool', { text: 'select 1', values: [], queryMode: 'extended' }]);
});

test('transaction(): BEGIN, the work, COMMIT, then the client goes back to the pool', async () => {
  const { FakePool, log } = fakePoolClass();
  const driver = createPgDriver({ connectionString: 'postgres://x', Pool: FakePool });
  const out = await driver.transaction(async (q) => { await q.query('select $1', [1]); return 'done'; });
  assert.equal(out, 'done');
  assert.deepEqual(log.map(([k, c]) => (k === 'client' ? (c.text ?? c) : `${k}:${c ?? ''}`)),
    ['begin', 'select $1', 'commit', 'release:reuse']);
});

test('transaction(): a failure rolls back and rethrows; a failed rollback destroys the client', async () => {
  const { FakePool, log } = fakePoolClass();
  const driver = createPgDriver({ connectionString: 'postgres://x', Pool: FakePool });
  await assert.rejects(driver.transaction(async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(log.slice(-2), [['client', 'rollback'], ['release', 'reuse']]);

  const broken = fakePoolClass({ failOn: 'rollback' });
  const driver2 = createPgDriver({ connectionString: 'postgres://x', Pool: broken.FakePool });
  await assert.rejects(driver2.transaction(async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(broken.log.at(-1), ['release', 'destroy']);
});

test('session(): one dedicated client; exec() runs a whole SQL file by the simple protocol', async () => {
  const { FakePool, log } = fakePoolClass();
  const driver = createPgDriver({ connectionString: 'postgres://x', Pool: FakePool });
  await driver.session(async (s) => { await s.exec('create table a(); create table b();'); await s.query('select 2'); });
  assert.deepEqual(log.map(([k, c]) => (k === 'client' ? (c.text ?? c) : k)),
    ['create table a(); create table b();', 'select 2', 'release']);
  await driver.close();
  assert.deepEqual(log.at(-1), ['end']);
});

test('poolSizeFromEnv: default 10, bounded to 2-50', () => {
  assert.equal(poolSizeFromEnv({}), 10);
  assert.equal(poolSizeFromEnv({ NVR_APP_DB_POOL: '20' }), 20);
  assert.equal(poolSizeFromEnv({ NVR_APP_DB_POOL: '1' }), 2);
  assert.equal(poolSizeFromEnv({ NVR_APP_DB_POOL: '500' }), 50);
  assert.equal(poolSizeFromEnv({ NVR_APP_DB_POOL: 'lots' }), 10);
});

test('readUrlFile reads a postgres URL and never echoes the file content in its errors', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-db-url-'));
  try {
    const good = path.join(dir, 'good'); await writeFile(good, 'postgres://app:pw@db:5432/nvr\n');
    assert.equal(await readUrlFile(good), 'postgres://app:pw@db:5432/nvr');
    const bad = path.join(dir, 'bad'); await writeFile(bad, 'mysql://root:hunter2@db');
    await assert.rejects(readUrlFile(bad), (err) => !/hunter2/.test(err.message));
    await assert.rejects(readUrlFile(path.join(dir, 'missing')), /cannot read the database URL file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a connection is waited for at most 5 s by default; an exhausted pool fails instead of hanging', async () => {
  const { FakePool } = fakePoolClass();
  createPgDriver({ connectionString: 'postgres://x', Pool: FakePool });
  assert.equal(FakePool.instance.config.connectionTimeoutMillis, 5_000);

  // The real pg.Pool, with a stand-in client that never touches the network.
  const { default: pg } = await import('pg');
  const { EventEmitter } = await import('node:events');
  class FakeClient extends EventEmitter {
    connect(cb) { setImmediate(() => cb?.(null)); return cb ? undefined : Promise.resolve(); }
    query(config) { return Promise.resolve({ rows: [{ text: config.text ?? config }], rowCount: 0 }); }
    end(cb) { setImmediate(() => cb?.()); return cb ? undefined : Promise.resolve(); }
  }
  class OfflinePool extends pg.Pool { constructor(config) { super({ ...config, Client: FakeClient }); } }
  const driver = createPgDriver({ connectionString: 'postgres://x', max: 1, connectionTimeoutMillis: 100, Pool: OfflinePool });
  let release;
  const holding = driver.transaction(() => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  await assert.rejects(driver.transaction(async () => 'never'), /timeout/i);
  assert.ok(Date.now() - started < 2_000, 'it failed promptly');
  release();
  await holding;
  await driver.close();
});
