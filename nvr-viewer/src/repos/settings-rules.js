// The limits and id rules every settings-backup repository follows (JSON and Postgres).

/** Single changes kept per recorder (newest first). */
export const MAX_CHANGES = 50;
/** Whole-settings snapshots kept per recorder (newest first). */
export const MAX_SNAPSHOTS = 20;
/** Change and snapshot ids: time-sortable, as the settings engine makes them. */
export const ID_RE = /^[a-z0-9-]{6,40}$/;
/** A recorder's public id. */
export const NVR_RE = /^[a-f0-9]{8}$/;

/** @returns {never} */
export function badNvrId() {
  throw new Error('Bad recorder id');
}
