// "What's new" after an update: the notes of every version since the one that ran here before, until the
// person has seen them. A first installation has nothing to compare with, so it shows none.
import { hasSecurityFix, notesBetween } from './release-notes.js';
import { isNewer } from './versions.js';

/**
 * @param {{ memory: { get: Function, set: Function }, version: string, notes: readonly any[], isFirstRun: boolean }} deps
 *   notes: of this version and earlier ones; isFirstRun: the app never ran on this PC
 */
export function createWhatsNew({ memory, version, notes, isFirstRun }) {
  // Versions before 1.0.2 did not note which one was seen.
  if (!memory.get('seenVersion')) memory.set('seenVersion', isFirstRun ? version : '1.0.1');
  return Object.freeze({
    /** @returns {{ version: string, notes: readonly any[], hasSecurityFix: boolean }|null} */
    unseen() {
      const seen = memory.get('seenVersion');
      if (!isNewer(version, seen)) return null;
      const since = notesBetween(notes, seen, version);
      return since.length ? Object.freeze({ version, notes: since, hasSecurityFix: hasSecurityFix(since) }) : null;
    },
    markSeen: () => memory.set('seenVersion', version),
    /** Every version's notes, newest first. */
    all: () => notes,
  });
}
