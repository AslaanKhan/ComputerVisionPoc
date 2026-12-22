// Per-recorder Live alerts settings (on/off, the chosen kinds, the backup of the recorder's
// triggers) live in the live-alert repository (src/repos/live-alerts.json.js); this module keeps
// the name the alerts module has always imported.
export { createLiveAlertsJson as createAlertSettings } from '../repos/live-alerts.json.js';
