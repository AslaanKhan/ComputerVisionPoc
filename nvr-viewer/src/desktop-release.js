// The desktop app's installer, offered for download by this server (NVR_APP_DESKTOP_DIR): a folder with
// release.json { version, file, size, sha256, signature, notes?, notesSignature? } and the installer it names. scripts/dist.js in ../desktop
// writes both. The app itself reads the same answer to see whether there is a newer version, and installs
// it only when the signature is ours: this server only passes it on and has no key to make one.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const VERSION_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const FILE_RE = /^[\w.-]{1,100}\.exe$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
/** What is new, as signed text the app checks itself; longer than this is not passed on. */
const MAX_NOTES_CHARS = 60_000;
const SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/;

/**
 * @param {{ dir: string, logger?: { warn: Function } }} opts  dir: '' offers nothing
 * @returns {{ current: () => Promise<{ version: string, size: number, sha256: string, signature: string|null, file: string, path: string }|null> }}
 */
export function createDesktopRelease({ dir, logger = null }) {
  let said = '';
  const warnOnce = (text) => { if (said !== text) { said = text; logger?.warn?.(text); } };
  return Object.freeze({
    /** The installer offered now, or null when there is none (or it is not the file release.json describes). */
    async current() {
      if (!dir) return null;
      try {
        const { version, file, size, sha256, signature = null, notes, notesSignature } = JSON.parse(await readFile(path.join(dir, 'release.json'), 'utf8'));
        if (!VERSION_RE.test(version) || !FILE_RE.test(file) || !SHA256_RE.test(sha256)
          || (signature !== null && !SIGNATURE_RE.test(signature))) throw new Error('release.json is not complete');
        const full = path.join(dir, file);
        if ((await stat(full)).size !== size) throw new Error(`${file} is not the size release.json says`);
        const hasNotes = typeof notes === 'string' && notes.length <= MAX_NOTES_CHARS && SIGNATURE_RE.test(String(notesSignature));
        return Object.freeze({ version, size, sha256, signature, file, path: full, ...(hasNotes ? { notes, notesSignature } : {}) });
      } catch (err) {
        warnOnce(`The desktop app is not offered for download: ${err.code === 'ENOENT' ? 'no release.json or installer in NVR_APP_DESKTOP_DIR' : err.message}`);
        return null;
      }
    },
  });
}
