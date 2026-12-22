// The restore drill's check (spec §15.2 step 5, §15.4). deploy/postgres/restore-drill.sh restores the
// newest pg_dump into a throwaway Postgres on a private Docker network, then runs this inside the app
// image against it: the startup schema check (checkSchema, the same one the app runs, §15.3) and a row
// count of every table in schema app, compared with the counts the shell read from the live database.
//
// Usage: node scripts/restore-drill.js [--strict]
//   NVR_DRILL_DB_URL_FILE  a file holding the scratch database's URL, or
//   NVR_DRILL_DB_URL       the URL itself, only when it holds no password (the drill's throwaway
//                          server trusts its private network, so it needs none)
//   NVR_DRILL_EXPECT       optional JSON {"table": count, ...} (the live counts)
//   --strict               a count that differs fails the drill (the PC self-test: nothing writes
//                          between the dump and the drill). Without it a difference is only reported,
//                          since the live database keeps changing after the nightly dump.
// Exit codes: 0 pass, 1 fail, 2 not configured.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createPgDriver, readUrlFile } from '../src/db/pool.js';
import { checkSchema } from '../src/db/migrate.js';

export const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations');
const TABLE_NAME = /^[a-z_][a-z0-9_]*$/;
const SCHEMA = 'app';
const expectedSchema = z.record(z.string().regex(TABLE_NAME), z.number().int().nonnegative());

/** @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} Queryable */
/** @typedef {{ table: string, restored: number|null, expected: number|null }} Difference */
/**
 * @typedef {{ schemaOk: boolean, version: number|null, schemaError: string|null,
 *   counts: Record<string, number>, differences: Difference[] }} DrillResult
 */

/**
 * Row counts of every table in schema app, in table-name order.
 * @param {Queryable} db
 * @returns {Promise<Readonly<Record<string, number>>>}
 */
export async function countRows(db) {
  const { rows } = await db.query(
    `select tablename from pg_catalog.pg_tables where schemaname = $1 order by tablename`, [SCHEMA],
  );
  const counts = {};
  for (const { tablename } of rows) {
    // Names come from the catalog; the pattern check makes the quoting below safe by construction.
    if (!TABLE_NAME.test(tablename)) throw new Error(`unexpected table name in schema ${SCHEMA}`);
    const result = await db.query(`select count(*)::bigint as n from ${SCHEMA}."${tablename}"`);
    counts[tablename] = Number(result.rows[0].n);
  }
  return Object.freeze(counts);
}

/**
 * Tables whose count differs, or that exist on one side only (null = missing there).
 * @param {Record<string, number>} restored
 * @param {Record<string, number>} expected
 * @returns {Difference[]}
 */
export function compareCounts(restored, expected) {
  const tables = [...new Set([...Object.keys(restored), ...Object.keys(expected)])].sort();
  return tables
    .map((table) => ({ table, restored: restored[table] ?? null, expected: expected[table] ?? null }))
    .filter((d) => d.restored !== d.expected);
}

/**
 * @param {string|undefined} text JSON from NVR_DRILL_EXPECT
 * @returns {Record<string, number>|null} null when not given
 */
export function parseExpected(text) {
  if (text === undefined || text.trim() === '') return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('the expected counts (NVR_DRILL_EXPECT) are not valid JSON');
  }
  const parsed = expectedSchema.safeParse(value);
  if (!parsed.success) throw new Error('the expected counts (NVR_DRILL_EXPECT) must map table names to whole numbers');
  return parsed.data;
}

/**
 * The scratch database's URL. A URL with a password is accepted only from a file. Errors never hold it.
 * @param {Record<string, string|undefined>} env
 * @returns {Promise<string>}
 */
export async function drillUrl(env) {
  const file = (env.NVR_DRILL_DB_URL_FILE ?? '').trim();
  if (file) return readUrlFile(file);
  const url = (env.NVR_DRILL_DB_URL ?? '').trim();
  if (!url) throw new Error('set NVR_DRILL_DB_URL_FILE or NVR_DRILL_DB_URL to the scratch database');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('NVR_DRILL_DB_URL is not a URL');
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) throw new Error('NVR_DRILL_DB_URL is not a postgres:// URL');
  if (parsed.password) throw new Error('NVR_DRILL_DB_URL holds a password: put the URL in a file and use NVR_DRILL_DB_URL_FILE');
  return url;
}

/**
 * @param {{ db: Queryable, migrationsDir?: string, expected?: Record<string, number>|null }} options
 * @returns {Promise<DrillResult>}
 */
export async function runDrill({ db, migrationsDir = MIGRATIONS, expected = null }) {
  let schemaOk = true;
  let version = null;
  let schemaError = null;
  try {
    ({ version } = await checkSchema(db, migrationsDir));
  } catch (err) {
    schemaOk = false;
    schemaError = err.message;
  }
  const counts = await countRows(db);
  const differences = expected ? compareCounts(counts, expected) : [];
  return { schemaOk, version, schemaError, counts, differences };
}

const pad = (value, width) => String(value ?? '-').padEnd(width);

/**
 * @param {DrillResult} result
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, text: string }}
 */
export function formatReport(result, { strict = false } = {}) {
  const ok = result.schemaOk && (!strict || result.differences.length === 0);
  const total = Object.values(result.counts).reduce((sum, n) => sum + n, 0);
  const lines = [
    `restore drill: ${ok ? 'PASS' : 'FAIL'}`,
    result.schemaOk
      ? `  schema check: OK (version ${result.version})`
      : `  schema check: FAILED: ${result.schemaError}`,
    `  tables: ${Object.keys(result.counts).length}, rows: ${total}`,
    ...Object.entries(result.counts).filter(([, n]) => n > 0).map(([table, n]) => `    ${pad(table, 28)} ${n}`),
  ];
  if (result.differences.length > 0) {
    lines.push(`  counts that differ from the live database${strict ? '' : ' (not a failure: it has moved on since the dump)'}:`);
    lines.push(`    ${pad('table', 28)} ${pad('restored', 9)} live`);
    for (const d of result.differences) lines.push(`    ${pad(d.table, 28)} ${pad(d.restored, 9)} ${d.expected ?? '-'}`);
  }
  return { ok, text: `${lines.join('\n')}\n` };
}

async function main(argv, env) {
  const strict = argv.includes('--strict');
  let url;
  let expected;
  try {
    url = await drillUrl(env);
    expected = parseExpected(env.NVR_DRILL_EXPECT);
  } catch (err) {
    process.stderr.write(`restore drill: ${err.message}\n`);
    return 2;
  }
  const driver = createPgDriver({ connectionString: url, max: 1 });
  try {
    const result = await runDrill({ db: driver, expected });
    const report = formatReport(result, { strict });
    process.stdout.write(report.text);
    return report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`restore drill: FAIL: ${err.code ?? ''} ${err.message}\n`);
    return 1;
  } finally {
    await driver.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
