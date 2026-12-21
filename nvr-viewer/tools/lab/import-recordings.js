// Copies recordings made with another findings folder (e.g. a test run with LAB_FINDINGS_DIR set)
// into the lab's findings folder, so they show on its replay page. Files are copied (never
// overwritten) and indexed as kept, with a note. Safe while the lab server runs: SQLite takes its
// own locks, and only new rows are added.
// Usage: node tools/lab/import-recordings.js <other findings folder> [note]
import { copyFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFindings, FINDINGS_DIR } from './findings-db.js';
import { videoPath } from './video-files.js';

/**
 * @param {{ from: string, to?: string, note: string }} options
 * @returns {Promise<{ copied: string[], skipped: string[] }>}
 */
export async function importRecordings({ from, to = FINDINGS_DIR, note }) {
  if (path.resolve(from) === path.resolve(to)) throw new Error('The two folders are the same');
  const source = createFindings({ dir: from });
  const target = createFindings({ dir: to });
  const copied = [];
  const skipped = [];
  try {
    const known = target.recordings.files();
    for (const r of source.recordings.list()) {
      const src = videoPath(path.join(from, 'video'), r.file);
      const dest = videoPath(path.join(to, 'video'), r.file);
      if (!src || !dest || !existsSync(src) || known.has(r.file) || existsSync(dest) || r.endedAt === null) {
        skipped.push(r.file);
        continue;
      }
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
      target.recordings.insert({ ...r, kept: true, note: r.note ? `${note}; ${r.note}` : note });
      copied.push(r.file);
    }
  } finally {
    source.close();
    target.close();
  }
  return { copied, skipped };
}

async function main() {
  const [from, note = `agent test, ${new Date().toISOString().slice(0, 10)}`] = process.argv.slice(2);
  if (!from) {
    process.stderr.write('Usage: node tools/lab/import-recordings.js <other findings folder> [note]\n');
    process.exit(2);
  }
  const { copied, skipped } = await importRecordings({ from, note });
  process.stdout.write(`Copied ${copied.length} recording(s) into ${FINDINGS_DIR}, kept with the note "${note}".\n`);
  for (const f of copied) process.stdout.write(`  ${f}\n`);
  if (skipped.length) process.stdout.write(`Skipped ${skipped.length}: ${skipped.join(', ')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { process.stderr.write(`${err.message}\n`); process.exit(1); });
}
