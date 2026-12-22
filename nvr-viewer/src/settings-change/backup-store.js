// Settings backups and change records live in the settings-backup repository
// (src/repos/settings-backups.json.js: <data>/settings-backups/<recorder>/, mode 600, summaries only
// through the API). This module keeps the names the settings engine has always imported.
import { randomBytes } from 'node:crypto';

export { createSettingsBackupsJson as createBackupStore } from '../repos/settings-backups.json.js';

/** A new id that sorts by time: "<ms base36>-<random>". */
export const newId = (now = Date.now()) => `${now.toString(36)}-${randomBytes(4).toString('hex')}`;
