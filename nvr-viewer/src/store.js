// Saved recorders. The records live behind the recorder repository (src/repos); this module keeps
// the names the rest of the app has always imported.
export { MAX_WAITING_CERTIFICATES, toPublic } from './repos/recorder-rules.js';
export { createRecordersJson as createStore } from './repos/recorders.json.js';

/** @typedef {import('./repos/recorder-rules.js').NvrRecord} NvrRecord */
/** @typedef {import('./repos/recorder-rules.js').PublicNvr} PublicNvr */
/** @typedef {import('./repos/recorder-rules.js').WaitingCertificate} WaitingCertificate */
