#!/usr/bin/env node
// JSON → Postgres migration (spec §5.3): moves today's data folder into the MoreYeahs org.
//
//   npm run migrate:json -- --data /data [--clips /path/to/clips] [--dry-run]
//
// Stop the app first. The script refuses while a fresh temp file shows the app is still writing. It is
// safe to run again: rows already there are kept and counted. Everything is then read back through the
// Postgres repositories and compared with the JSON files; exit code 0 means identical. It prints counts
// only: a difference names the kind, the id and the field, never a value. The JSON files are not
// changed; the marker MIGRATED_TO_PG (time and counts) is written after a verified run.
//
// Run it with the app's environment: a legacy flag that is on (NVR_APP_CPPLUS_WRITES=1, ...) and that
// MoreYeahs' plan has off becomes an override for MoreYeahs, so nothing the server does today is lost
// (src/migrate-json/legacy-overrides.js; never for platform-only features).
//
// The work is done by src/migrate-json/. A script cannot name systemFor() (only the composition root
// may, test/db-system-callers.test.js), so the database, its system capability for this file and the
// org keys come from the composition root's openMigrateJson() (src/server.js).

import { stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { migrateJson, KINDS } from '../src/migrate-json/run.js';
import { countFreshTempFiles } from '../src/migrate-json/sources.js';
import { writeMarker } from '../src/migrate-json/marker.js';

const USAGE = 'Usage: npm run migrate:json -- --data /data [--clips /path/to/clips] [--dry-run]';

/** @param {string[]} argv @returns {{ dataDir: string, clipsDir?: string, dryRun: boolean }|null} */
function parse(argv) {
  try {
    const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      data: { type: 'string' }, clips: { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
    } });
    if (!values.data) return null;
    return { dataDir: path.resolve(values.data), clipsDir: values.clips ? path.resolve(values.clips) : undefined, dryRun: values['dry-run'] };
  } catch {
    return null;
  }
}

const isDir = async (dir) => (await stat(dir).catch(() => null))?.isDirectory() === true;

const countLine = (label, c) => `${label}: ${c.inJson} in JSON, ${c.added} added, ${c.already} already there, `
  + `${c.otherOrg} in another org, ${c.leftOut} left out\n`;

/** Prints a finished run; returns the exit code. */
async function report(result, { dataDir, stdout, stderr }) {
  if (result.dryRun) {
    stdout.write('Dry run: nothing was written.\n');
    for (const [key, label] of KINDS) stdout.write(`${label}: ${result.found[key]} in JSON\n`);
    stdout.write(`overrides from legacy settings (would write): ${result.overrides.join(', ') || 'none'}\n`);
    return 0;
  }
  for (const [key, label] of KINDS) stdout.write(countLine(label, result.counts[key]));
  stdout.write(`overrides from legacy settings: ${result.overrides.join(', ') || 'none'}\n`);
  stdout.write(result.org.ownerUserId ? 'MoreYeahs Owner: the first super admin.\n' : 'MoreYeahs Owner: none yet (no super admin).\n');
  if (result.mismatches.length) {
    stderr.write(`Verification failed: ${result.mismatches.length} difference(s). The marker was not written.\n`);
    for (const m of result.mismatches) stderr.write(`  ${m.kind} ${m.id} ${m.field}\n`);
    return 1;
  }
  const counts = Object.fromEntries(KINDS.map(([key]) => [key, result.counts[key]]));
  await writeMarker(dataDir, { at: new Date().toISOString(), counts, overrides: result.overrides });
  stdout.write('Verified: identical. Marker written.\n');
  return 0;
}

/**
 * Runs the command. Exported for the test.
 * @param {{ argv: string[], sys: { system: Function }, db: import('../src/db/tx.js').Db, orgKeys: any,
 *   stdout: { write: (s: string) => unknown }, stderr: { write: (s: string) => unknown }, nowMs?: number,
 *   env?: Record<string, string|undefined> }} io
 *   sys: the system capability for this file (reason migrate-json); env: the app's environment (legacy flags)
 * @returns {Promise<number>} the exit code: 0 identical, 1 failed or different, 2 bad arguments
 */
export async function runMigrateJson({ argv, sys, db, orgKeys, stdout, stderr, nowMs = Date.now(), env = process.env }) {
  const args = parse(argv);
  if (!args || !(await isDir(args.dataDir))) {
    stderr.write(`${args ? 'The data folder does not exist.\n' : ''}${USAGE}\n`);
    return 2;
  }
  if ((await countFreshTempFiles(args.dataDir, nowMs)) > 0) {
    stderr.write('A file in the data folder is being written right now: stop the app first, then run this again.\n');
    return 1;
  }
  const inSystem = (fn) => sys.system('migrate-json', fn);
  try {
    const result = await migrateJson({ inSystem, db, orgKeys, env, ...args });
    return await report(result, { dataDir: args.dataDir, stdout, stderr });
  } catch (err) {
    stderr.write(`Migration stopped: ${err?.message ?? 'unknown error'}\n`);
    return 1;
  }
}

async function main() {
  const { openMigrateJson } = await import('../src/server.js');
  let opened;
  try {
    opened = await openMigrateJson(process.env);
  } catch (err) {
    process.stderr.write(`migrate-json: cannot open the database: ${err.message}\n`);
    process.exitCode = 3;
    return;
  }
  try {
    process.exitCode = await runMigrateJson({ argv: process.argv.slice(2), sys: opened.sys, db: opened.db, orgKeys: opened.orgKeys,
      stdout: process.stdout, stderr: process.stderr });
  } finally {
    await opened.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
