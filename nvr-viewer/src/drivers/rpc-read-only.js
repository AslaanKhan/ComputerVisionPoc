// Which raw JSON-RPC commands the installer's console may send to a CP Plus recorder: reads only.
// Writes and moves stay behind the CP Plus switches (observed-commands.js), so the console is an
// allow-list of read verbs rather than a block-list of the many ways to change a recorder.

/** A method's last part that only reads: get…, list… (also the encrypted secGet…/secList…). */
const READ_VERB_RE = /^(?:get|list|secGet|secList)(?:[A-Z0-9_]|$)/;
/** Object instances (needed before many reads) and the session keep-alive change nothing. */
const HARMLESS = new Set(['factory.instance', 'global.keepAlive']);
/** Namespaces refused whatever the verb: camera moves are switched off for CP Plus as a whole. */
const BLOCKED_NAMESPACES = new Set(['ptz']);
const PART_RE = /^[A-Za-z_]\w*$/;

/**
 * Whether a console command only reads (sent to a CP Plus recorder only when true).
 * @param {unknown} method  e.g. "magicBox.getDeviceType" @returns {boolean}
 */
export function isReadOnlyRpc(method) {
  if (typeof method !== 'string') return false;
  const parts = method.split('.');
  if (parts.length < 2 || !parts.every((p) => PART_RE.test(p))) return false;
  if (BLOCKED_NAMESPACES.has(parts[0].toLowerCase())) return false;
  if (HARMLESS.has(method) || HARMLESS.has(parts.slice(-2).join('.'))) return true;
  return READ_VERB_RE.test(parts.at(-1));
}
