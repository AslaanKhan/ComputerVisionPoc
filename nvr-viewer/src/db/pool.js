// The production driver: a node-postgres pool behind the small driver interface of tx.js (§4.2).
// Connection URLs come only from *_FILE secrets (§2.4) and never appear in a log line or an error.
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const POOL_DEFAULT = 10;
const POOL_MIN = 2;
const POOL_MAX = 50;
const IDLE_TIMEOUT_MS = 30_000;
/** How long a caller waits for a free connection: an exhausted pool fails a request, never hangs it. */
const CONNECT_TIMEOUT_MS = 5_000;
const APPLICATION_NAME = 'nvr-viewer';

/**
 * The pool size from NVR_APP_DB_POOL: default 10, clamped to 2-50.
 * @param {Record<string, string|undefined>} [env]
 * @returns {number}
 */
export function poolSizeFromEnv(env = process.env) {
  const n = Number.parseInt(env.NVR_APP_DB_POOL ?? '', 10);
  if (!Number.isFinite(n)) return POOL_DEFAULT;
  return Math.min(POOL_MAX, Math.max(POOL_MIN, n));
}

/**
 * Reads a connection URL from a secret file (Docker secret). Errors name the file, never its content.
 * @param {string} file
 * @returns {Promise<string>}
 */
export async function readUrlFile(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read the database URL file ${file} (${err.code ?? 'error'})`);
  }
  const url = text.trim();
  if (!/^postgres(ql)?:\/\/\S+$/.test(url)) throw new Error(`the database URL file ${file} does not hold a postgres:// URL`);
  return url;
}

/** Always the extended protocol: even a parameterless call can never carry two statements. */
const extended = (text, values = []) => ({ text, values, queryMode: 'extended' });
const result = (r) => ({ rows: r.rows, rowCount: r.rowCount ?? r.rows.length });

/**
 * @param {{ connectionString: string, max?: number, connectionTimeoutMillis?: number, Pool?: typeof pg.Pool,
 *   log?: { error?: (message: string) => void } }} options Pool: injectable for tests
 * @returns {import('./tx.js').Driver}
 */
export function createPgDriver({
  connectionString, max = POOL_DEFAULT, connectionTimeoutMillis = CONNECT_TIMEOUT_MS, Pool = pg.Pool, log,
}) {
  const pool = new Pool({
    connectionString, max, idleTimeoutMillis: IDLE_TIMEOUT_MS, connectionTimeoutMillis, application_name: APPLICATION_NAME,
  });
  // An idle client that dies (server restart) emits 'error' on the pool; unhandled, it would crash the app.
  pool.on('error', (err) => log?.error?.(`database pool: idle connection lost (${err.code ?? err.message})`));

  const onClient = (client) => ({ query: async (sql, params) => result(await client.query(extended(sql, params))) });

  const transaction = async (fn) => {
    const client = await pool.connect();
    let broken = null;
    try {
      await client.query('begin');
      const out = await fn(onClient(client));
      await client.query('commit');
      return out;
    } catch (err) {
      try { await client.query('rollback'); } catch (rollbackErr) { broken = rollbackErr; }
      throw err;
    } finally {
      client.release(broken ?? undefined); // a client whose rollback failed is destroyed, not reused
    }
  };

  const session = async (fn) => {
    const client = await pool.connect();
    let broken = null;
    try {
      // exec(): the simple protocol, for whole migration files. Only the migration runner gets a session.
      return await fn({ ...onClient(client), exec: async (sql) => { await client.query(sql); } });
    } catch (err) {
      broken = err;
      throw err;
    } finally {
      client.release(broken ? true : undefined);
    }
  };

  return Object.freeze({
    query: async (sql, params) => result(await pool.query(extended(sql, params))),
    transaction,
    session,
    close: () => pool.end(),
  });
}
