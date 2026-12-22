// The master key (spec §2.4, §3.10): 32 random bytes, base64, in the file named by
// NVR_APP_MASTER_KEY_FILE (a Docker secret). It only wraps the orgs' data keys. On Linux the file must
// not be readable by group or others (mode 0600 or stricter); Windows has no such mode bits, so the
// check is skipped there. Errors name the file, never its content.
//
// Make one (umask 077 so the file is created 0600; a plain `> master.key` gives 0644, which is refused):
//   (umask 077; node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" > master.key)
import { readFile, stat } from 'node:fs/promises';
import { createSecretKey } from 'node:crypto';

const KEY_BYTES = 32;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The id stored in org_keys.kek_id for keys wrapped by this master key ('kms:<arn>' later). */
export const FILE_KEK_ID = 'file:v1';
/** The key version written into the header of values the master key encrypts. */
export const FILE_KEK_VERSION = 1;

/**
 * @param {string} file
 * @param {{ platform?: string }} [options] platform: injectable for tests
 * @returns {Promise<{ kekId: string, version: number, key: import('node:crypto').KeyObject }>}
 */
export async function loadMasterKey(file, { platform = process.platform } = {}) {
  let text;
  let mode;
  try {
    mode = (await stat(file)).mode;
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read the master key file ${file} (${err.code ?? 'error'})`);
  }
  if (platform !== 'win32' && (mode & 0o077) !== 0) {
    throw new Error(`the master key file ${file} must have mode 0600 (no group or other access)`);
  }
  const encoded = text.trim();
  const raw = BASE64.test(encoded) ? Buffer.from(encoded, 'base64') : Buffer.alloc(0);
  try {
    if (raw.length !== KEY_BYTES || raw.toString('base64') !== encoded) {
      throw new Error(`the master key file ${file} must hold 32 random bytes in base64`);
    }
    return { kekId: FILE_KEK_ID, version: FILE_KEK_VERSION, key: createSecretKey(raw) };
  } finally {
    raw.fill(0);
  }
}
