// What changed in each version ("What's new"), in config/release-notes.json, newest first:
//   [{ version, date: "2026-12-24", items: [{ kind: "security"|"new"|"better"|"fixed", text }] }]
// They travel with an update as text with its own signature, so what a person reads before installing is
// ours too, and an app that does not know about notes yet still takes the update.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { isNewer } from './versions.js';

const PURPOSE = 'nvr-viewer-desktop-release-notes';
const KINDS = new Set(['security', 'new', 'better', 'fixed']);
const VERSION_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_VERSIONS = 30;
const MAX_ITEMS = 40;
const MAX_TEXT = 300;
/** The longest text of notes a server may send or pass on. */
export const MAX_NOTES_CHARS = 60_000;

const messageOf = (version, text) => Buffer.from([PURPOSE, version, text].join('\n'), 'utf8');

/** @param {string} version @param {string} text @param {string} privateKey PEM @returns {string} base64 */
export const signNotes = (version, text, privateKey) => sign(null, messageOf(version, text), createPrivateKey(privateKey)).toString('base64');

function cleanEntry(entry) {
  if (!VERSION_RE.test(String(entry?.version)) || !Array.isArray(entry.items)) return null;
  const items = entry.items.slice(0, MAX_ITEMS)
    .filter((i) => KINDS.has(i?.kind) && typeof i.text === 'string' && i.text.trim())
    .map((i) => Object.freeze({ kind: i.kind, text: i.text.trim().slice(0, MAX_TEXT) }));
  return items.length ? Object.freeze({ version: entry.version, date: DATE_RE.test(String(entry.date)) ? entry.date : null, items: Object.freeze(items) }) : null;
}

/** Notes as they are shown; anything malformed is left out. @param {unknown} value */
export const cleanNotes = (value) => Object.freeze((Array.isArray(value) ? value : []).slice(0, MAX_VERSIONS).map(cleanEntry).filter(Boolean));

/** @param {string} text */
export function parseNotes(text) {
  try { return cleanNotes(JSON.parse(text)); } catch { return cleanNotes([]); }
}

/** An offered release's notes when they are signed by us, else none (the update itself has its own signature). */
export function signedNotes({ version, notes, notesSignature }, publicKey) {
  if (typeof notes !== 'string' || typeof notesSignature !== 'string' || notes.length > MAX_NOTES_CHARS) return cleanNotes([]);
  return verify(null, messageOf(version, notes), createPublicKey(publicKey), Buffer.from(notesSignature, 'base64')) ? parseNotes(notes) : cleanNotes([]);
}

/** What came after one version, up to another. @param {ReturnType<typeof cleanNotes>} notes @param {string} after @param {string} upTo */
export const notesBetween = (notes, after, upTo) => notes.filter((n) => isNewer(n.version, after) && !isNewer(n.version, upTo));

export const hasSecurityFix = (notes) => notes.some((n) => n.items.some((i) => i.kind === 'security'));
