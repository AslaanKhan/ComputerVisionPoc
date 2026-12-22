// `npm run test:pg`: the Docker test tier (spec §14.1). Starts a throwaway postgres:18-alpine
// (test/compose.pg.yaml) on a random loopback port, runs the database integration tests against it
// (NVR_TEST_DB_URL) plus the race tests that need real connections, and always removes the container
// and its volumes, on success, failure or Ctrl+C.
//
// Usage: npm run test:pg [-- test/some.test.js ...]   (default: every integration file, see below)
// Exit codes: the test run's own; 2 when Docker is missing or the server would not start.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCKED_PORTS } from '../test/helpers/network-guard.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE = path.join(ROOT, 'test', 'compose.pg.yaml');
const PROJECT = `nvrtest${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(18).toString('hex'); // throwaway; never printed
const UP_TIMEOUT_S = 120;

/** Files that open a migrated database through the harness and don't reach into PGlite itself. */
const USES_TEST_DB =
  /import\s*\{[^}]*\b(openTestDb|withTestDb|openTenancyDb)\b[^}]*\}\s*from\s*'\.\/helpers\/(test-db|tenancy-fixture)\.js'/;
const PGLITE_ONLY = /\bpglite\b|openBlankPglite|templatePath/; // PGlite internals (case-sensitive: "PGlite" in prose is fine)
const ALWAYS = ['test/db-races.test.js'];

/** @returns {string[]} the integration test files, app-root relative */
export function integrationFiles(root = ROOT) {
  const dir = path.join(root, 'test');
  const picked = readdirSync(dir).filter((f) => f.endsWith('.test.js')).filter((f) => {
    const text = readFileSync(path.join(dir, f), 'utf8');
    return USES_TEST_DB.test(text) && !PGLITE_ONLY.test(text);
  }).map((f) => `test/${f}`);
  return [...new Set([...picked, ...ALWAYS])].sort();
}

const env = { ...process.env, NVR_TEST_PG_PASSWORD: PASSWORD };
const compose = (args) => spawnSync('docker', ['compose', '-f', COMPOSE, '-p', PROJECT, ...args],
  { cwd: ROOT, env, encoding: 'utf8' });

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  const down = compose(['down', '-v', '--remove-orphans', '--timeout', '5']);
  if (down.status !== 0) process.stderr.write(`test:pg: could not remove project ${PROJECT}: ${down.stderr}\n`);
}

function start() {
  if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0) {
    throw Object.assign(new Error('Docker is not running'), { exitCode: 2 });
  }
  const up = compose(['up', '-d', '--wait', '--wait-timeout', String(UP_TIMEOUT_S), '--quiet-pull']);
  if (up.status !== 0) throw Object.assign(new Error(`postgres did not start: ${up.stderr.trim()}`), { exitCode: 2 });
  const port = Number(/:(\d+)\s*$/.exec(compose(['port', 'postgres', '5432']).stdout)?.[1]);
  if (!Number.isInteger(port) || port <= 0) throw Object.assign(new Error('could not read the postgres port'), { exitCode: 2 });
  if (BLOCKED_PORTS.has(port)) throw Object.assign(new Error(`docker picked port ${port}, which tests block; run again`), { exitCode: 2 });
  return port;
}

function runTests(port, files) {
  const url = `postgres://postgres:${PASSWORD}@127.0.0.1:${port}/nvr`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'test', 'run.js'), ...files],
      { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NVR_TEST_DB_URL: url } });
    const stop = () => child.kill('SIGTERM');
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    child.on('exit', (code, signal) => resolve(signal ? 1 : code ?? 1));
  });
}

async function main() {
  const files = process.argv.length > 2 ? process.argv.slice(2) : integrationFiles();
  process.on('exit', cleanup); // last resort; the normal path cleans up in finally
  try {
    const port = start();
    process.stdout.write(`test:pg: postgres:18-alpine on 127.0.0.1:${port} (project ${PROJECT}); ${files.length} files\n`);
    return await runTests(port, files);
  } catch (err) {
    process.stderr.write(`test:pg: ${err.message}\n`);
    return err.exitCode ?? 1;
  } finally {
    cleanup();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
