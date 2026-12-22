// The storage switch and the startup checks of Postgres mode (user-management spec §2.4, §15.3).
//
// NVR_APP_STORAGE=json (the default) keeps today's JSON files. NVR_APP_STORAGE=postgres reads its secrets
// from files only (Docker secrets): NVR_APP_DB_URL_FILE (login role nvr_app), NVR_APP_DB_SYSTEM_URL_FILE
// (nvr_system) and NVR_APP_MASTER_KEY_FILE, by default under /run/secrets. Before the app serves anything:
//   1. the schema holds exactly this build's migrations, unchanged (migrate.js checkSchema);
//   2. the app's login role is not a superuser, has no BYPASSRLS and owns no app table (row-level security
//      would not hold for it);
//   3. the master key opens an org's data key (a round trip through org-keys.js), when one exists yet (the
//      first start, before scripts/bootstrap.js and the JSON import, has none: a warning, not a stop).
// Each failure stops the start with a message that names the problem, never a secret.
// (Written by the WEB integration lane for T1.11; the DB lane owns src/db and may move it.)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSchema } from './migrate.js';

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
export const SECRET_DEFAULTS = Object.freeze({
  appUrl: '/run/secrets/db_app_url',
  systemUrl: '/run/secrets/db_system_url',
  masterKey: '/run/secrets/nvr_master_key',
});
const STORAGES = Object.freeze(['json', 'postgres']);

/** A startup check that failed: the app must not start. */
export class StartupCheckError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StartupCheckError';
  }
}

const fileVar = (env, name, fallback) => String(env[name] ?? '').trim() || fallback;

/**
 * @param {Record<string, string|undefined>} env
 * @returns {Readonly<{ storage: 'json'|'postgres', appUrlFile: string, systemUrlFile: string, masterKeyFile: string }>}
 */
export function readStorageConfig(env) {
  const storage = String(env.NVR_APP_STORAGE ?? '').trim().toLowerCase() || 'json';
  if (!STORAGES.includes(storage)) throw new StartupCheckError(`NVR_APP_STORAGE must be json or postgres, not "${storage}".`);
  return Object.freeze({
    storage: /** @type {'json'|'postgres'} */ (storage),
    appUrlFile: fileVar(env, 'NVR_APP_DB_URL_FILE', SECRET_DEFAULTS.appUrl),
    systemUrlFile: fileVar(env, 'NVR_APP_DB_SYSTEM_URL_FILE', SECRET_DEFAULTS.systemUrl),
    masterKeyFile: fileVar(env, 'NVR_APP_MASTER_KEY_FILE', SECRET_DEFAULTS.masterKey),
  });
}

/**
 * The login role of a connection must not get around row-level security.
 * @param {import('./tx.js').Queryable} q  a connection of the app's login role (not inside SET ROLE)
 */
export async function checkLoginRole(q) {
  const { rows: [r] } = await q.query(`select r.rolname as name, r.rolsuper as superuser, r.rolbypassrls as bypass,
      (select count(*)::int from pg_tables t where t.schemaname = 'app' and t.tableowner = r.rolname) as owned
    from pg_roles r where r.rolname = session_user`);
  if (!r) throw new StartupCheckError('cannot read the database login role');
  if (r.superuser) throw new StartupCheckError(`the app's database role ${r.name} is a superuser; use nvr_app`);
  if (r.bypass) throw new StartupCheckError(`the app's database role ${r.name} has BYPASSRLS; use nvr_app`);
  if (r.owned > 0) throw new StartupCheckError(`the app's database role ${r.name} owns app tables; use nvr_app (nvr_owner owns them)`);
}

/**
 * The master key opens an org's data key: a value encrypted and decrypted again.
 * @param {{ encryptField: Function, decryptField: Function }} orgKeys @param {string} orgId an org with a data key
 */
export async function checkMasterKey(orgKeys, orgId) {
  const place = { table: 'orgs', rowId: orgId, column: 'startup_check' };
  try {
    const blob = await orgKeys.encryptField(orgId, place, 'startup check');
    const back = (await orgKeys.decryptField(orgId, place, blob)).toString('utf8');
    if (back !== 'startup check') throw new Error('round trip changed the value');
  } catch (err) {
    throw new StartupCheckError(`the master key does not open the org data keys (${err.code ?? err.message})`);
  }
}

/**
 * Every check of §15.3, in order.
 * @param {{ app: import('./tx.js').Queryable, orgKeys: object, keyedOrgId: string|null,
 *   migrationsDir?: string, checkRole?: boolean }} input  app: the app's login connection (a driver);
 *   keyedOrgId: an org that has a data key, or null when none has one yet
 * @returns {Promise<string[]>} warnings to log
 */
export async function runStartupChecks({ app, orgKeys, keyedOrgId, migrationsDir = MIGRATIONS_DIR, checkRole = true }) {
  try {
    await checkSchema(app, migrationsDir);
  } catch (err) {
    throw new StartupCheckError(err.message);
  }
  if (checkRole) await checkLoginRole(app);
  if (!keyedOrgId) return ['No org has a data key yet, so the master key could not be checked: run scripts/bootstrap.js and the JSON import.'];
  await checkMasterKey(orgKeys, keyedOrgId);
  return [];
}
