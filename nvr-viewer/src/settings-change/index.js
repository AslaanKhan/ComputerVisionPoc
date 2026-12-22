// Settings changes for the app: the engine (engine.js) on the recorder connections of the
// NVR service. CP Plus changes are off unless NVR_APP_CPPLUS_WRITES=1: their commands were seen
// only from the recorder's web page pressing Apply without changes, and the first real write
// needs the owner's go-ahead.
import { IsapiError } from '../isapi/client.js';
import { createSettingsBackupsJson } from '../repos/index.js';
import { createSettingsChanges } from './engine.js';
import { cpplusAdapter, cpplusBackupItems } from './cpplus-adapter.js';
import { hikvisionAdapter, hikvisionBackupItems } from './hikvision-adapter.js';
import { cpplusSerial, hikvisionSerial } from './device-identity.js';

const ADAPTERS = Object.freeze({
  cpplus: { adapter: cpplusAdapter, backupItems: cpplusBackupItems, serial: cpplusSerial },
  hikvision: { adapter: hikvisionAdapter, backupItems: hikvisionBackupItems, serial: hikvisionSerial },
});

/**
 * @param {{ service: { settingsBrand: Function, settingsClient: Function }, dir?: string,
 *   backups?: ReturnType<typeof createSettingsBackupsJson>, cpplusWrites?: boolean, logger?: object, engine?: object }} deps
 *   `backups`: the settings-backup repository (by default the JSON one on `dir`); `engine`: extra engine options (tests)
 */
export function createSettingsChangeService({ service, dir, backups: given = null, cpplusWrites = false, logger = null, engine = {} }) {
  const brandOf = (nvr) => {
    const brand = service.settingsBrand(nvr);
    return brand === 'cpplus' && !cpplusWrites ? null : brand;
  };
  const connect = async (nvr) => {
    const { brand, client } = await service.settingsClient(nvr);
    const pair = ADAPTERS[brand];
    if (!pair || brand !== brandOf(nvr)) throw new IsapiError('NOT_SUPPORTED', "Settings of this recorder can't be changed here.");
    return {
      adapter: pair.adapter(client), backupItems: (cameraNos) => pair.backupItems(client, cameraNos), serial: () => pair.serial(client),
    };
  };
  const backups = given ?? createSettingsBackupsJson(dir);
  const changes = createSettingsChanges({ connect, brandOf, backups, logger, ...engine });
  return Object.freeze({
    ...changes,
    /** Why a recorder offers no changes (shown instead of the list). */
    reasonOff: (nvr) => {
      if (brandOf(nvr)) return '';
      return service.settingsBrand(nvr) === 'cpplus'
        ? 'Changing CP Plus settings is switched off (NVR_APP_CPPLUS_WRITES).'
        : "Settings of this recorder can't be changed here.";
    },
    /** Deletes every backup and change record of a removed recorder (they may hold its passwords). */
    forget: (nvrId) => backups.forget(nvrId).catch((err) => logger?.warn?.(`Settings backups of ${nvrId} could not be deleted: ${err.message}`)),
  });
}
