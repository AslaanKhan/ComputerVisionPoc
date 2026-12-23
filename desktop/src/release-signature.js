// The signature of a release (Ed25519): made when the installer is built, checked by the app before it
// offers or runs an update.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

/** @typedef {{ version: string, size: number, sha256: string }} Release */

const PURPOSE = 'nvr-viewer-desktop-release';
/** Exactly what is signed: the name of its purpose first, so a signature made for anything else never fits. */
const messageOf = ({ version, size, sha256 }) => Buffer.from([PURPOSE, version, size, sha256].join('\n'), 'utf8');

/** @param {Release} release @param {string} privateKey PEM @returns {string} base64 */
export const signRelease = (release, privateKey) => sign(null, messageOf(release), createPrivateKey(privateKey)).toString('base64');

/** @param {Release & { signature?: unknown }} release @param {string} publicKey PEM @returns {boolean} */
export function isSigned(release, publicKey) {
  if (typeof release.signature !== 'string') return false;
  return verify(null, messageOf(release), createPublicKey(publicKey), Buffer.from(release.signature, 'base64'));
}
