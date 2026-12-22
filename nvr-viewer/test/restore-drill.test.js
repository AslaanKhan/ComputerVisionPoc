// The restore drill's check (scripts/restore-drill.js): after deploy/postgres/restore-drill.sh has
// restored the newest dump into a scratch server, this checks the schema and counts the rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/test-db.js';
import { seedCatalogue, seedOrg } from './helpers/db-seed.js';
import { listMigrations } from '../src/db/migrate.js';
import {
  countRows, compareCounts, parseExpected, drillUrl, runDrill, formatReport, MIGRATIONS,
} from '../scripts/restore-drill.js';

test('countRows counts every table of schema app, and sees a new row', async () => {
  await withTestDb(async ({ admin }) => {
    const before = await countRows(admin);
    assert.ok(Object.keys(before).length > 20, 'every app table is listed');
    assert.equal(typeof before.orgs, 'number');
    assert.ok('schema_migrations' in before);
    await seedCatalogue(admin);
    await seedOrg(admin, { slug: 'drill-co' });
    const after = await countRows(admin);
    assert.equal(after.orgs, before.orgs + 1);
    assert.deepEqual(Object.keys(after), [...Object.keys(after)].sort(), 'tables come in name order');
  });
});

test('runDrill passes the startup schema check and reports the newest migration', async () => {
  const newest = (await listMigrations(MIGRATIONS)).at(-1).version;
  await withTestDb(async ({ admin }) => {
    const result = await runDrill({ db: admin, migrationsDir: MIGRATIONS });
    assert.equal(result.schemaOk, true);
    assert.equal(result.version, newest);
    assert.deepEqual(result.differences, []);
  });
});

test('runDrill reports a schema that does not match the shipped migrations, without throwing', async () => {
  await withTestDb(async ({ admin }) => {
    await admin.query('delete from app.schema_migrations where version = (select max(version) from app.schema_migrations)');
    const result = await runDrill({ db: admin, migrationsDir: MIGRATIONS });
    assert.equal(result.schemaOk, false);
    assert.match(result.schemaError, /run npm run migrate/);
  });
});

test('runDrill compares with the expected counts', async () => {
  await withTestDb(async ({ admin }) => {
    const live = await countRows(admin);
    const same = await runDrill({ db: admin, migrationsDir: MIGRATIONS, expected: live });
    assert.deepEqual(same.differences, []);
    const moved = await runDrill({ db: admin, migrationsDir: MIGRATIONS, expected: { ...live, orgs: live.orgs + 2 } });
    assert.deepEqual(moved.differences, [{ table: 'orgs', restored: live.orgs, expected: live.orgs + 2 }]);
  });
});

test('compareCounts lists changed tables and tables found on one side only', () => {
  const diff = compareCounts({ a: 1, b: 2, c: 3 }, { a: 1, b: 5, d: 0 });
  assert.deepEqual(diff, [
    { table: 'b', restored: 2, expected: 5 },
    { table: 'c', restored: 3, expected: null },
    { table: 'd', restored: null, expected: 0 },
  ]);
});

test('parseExpected takes a JSON map of table to count and refuses anything else', () => {
  assert.deepEqual(parseExpected('{"orgs":2,"users":0}'), { orgs: 2, users: 0 });
  assert.equal(parseExpected(''), null);
  assert.equal(parseExpected(undefined), null);
  assert.throws(() => parseExpected('{"orgs":-1}'), /expected counts/);
  assert.throws(() => parseExpected('{"orgs":"2"}'), /expected counts/);
  assert.throws(() => parseExpected('not json'), /expected counts/);
});

test('drillUrl reads a file, or a plain URL only when it holds no password', async () => {
  assert.equal(await drillUrl({ NVR_DRILL_DB_URL: 'postgres://postgres@drill-db:5432/nvr' }), 'postgres://postgres@drill-db:5432/nvr');
  await assert.rejects(drillUrl({ NVR_DRILL_DB_URL: 'postgres://postgres:secret@drill-db/nvr' }), (err) => {
    assert.match(err.message, /password/);
    assert.doesNotMatch(err.message, /secret/);
    return true;
  });
  await assert.rejects(drillUrl({}), /NVR_DRILL_DB_URL/);
  await assert.rejects(drillUrl({ NVR_DRILL_DB_URL_FILE: '/nonexistent/drill-url' }), /cannot read/);
});

test('formatReport says PASS or FAIL, and counts differences fail only under --strict', () => {
  const good = { schemaOk: true, version: 10, schemaError: null, counts: { orgs: 2 }, differences: [] };
  assert.match(formatReport(good, { strict: true }).text, /PASS/);
  const moved = { ...good, differences: [{ table: 'orgs', restored: 2, expected: 3 }] };
  const lenient = formatReport(moved, { strict: false });
  assert.equal(lenient.ok, true);
  assert.match(lenient.text, /orgs\s+2\s+3/);
  assert.equal(formatReport(moved, { strict: true }).ok, false);
  const broken = { ...good, schemaOk: false, schemaError: 'database schema is at 9 but this build expects 10' };
  const failed = formatReport(broken, { strict: false });
  assert.equal(failed.ok, false);
  assert.match(failed.text, /FAIL/);
});
