// `npm run migrate`: applies src/db/migrations/*.sql to the database as role nvr_owner (spec §3.13).
// The connection URL comes only from the file named by NVR_APP_DB_MIGRATE_URL_FILE (a Docker secret)
// and is never printed. Exit codes: 0 done, 1 a migration was refused or failed, 2 not configured.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPgDriver, readUrlFile } from '../src/db/pool.js';
import { migrate, MigrationError } from '../src/db/migrate.js';
import { logger } from '../src/logger.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations');
/** Roles that read app.schema_migrations for the startup check (created by deploy/postgres/init.sql). */
const READERS = ['nvr_app', 'nvr_system'];

async function main() {
  const urlFile = process.env.NVR_APP_DB_MIGRATE_URL_FILE;
  if (!urlFile) {
    process.stderr.write('NVR_APP_DB_MIGRATE_URL_FILE is not set: point it at the file holding the nvr_owner URL\n');
    return 2;
  }
  let connectionString;
  try {
    connectionString = await readUrlFile(urlFile);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  const driver = createPgDriver({ connectionString, max: 1, log: logger });
  try {
    const { applied, current } = await migrate({ driver, dir: MIGRATIONS, readers: READERS, log: logger });
    logger.info(`migrate: ${applied.length} applied; schema at ${current ?? 'nothing'}`);
    return 0;
  } catch (err) {
    logger.error(`migrate: ${err instanceof MigrationError ? err.message : `unexpected error (${err.code ?? err.message})`}`);
    return 1;
  } finally {
    await driver.close();
  }
}

process.exitCode = await main();
