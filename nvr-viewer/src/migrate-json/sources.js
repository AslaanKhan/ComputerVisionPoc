// What JSON mode left in the data folder, read for the JSON → Postgres migration (spec §5.3). Read-only:
// unlike the JSON repositories, nothing here renames a damaged file, removes a temp file or makes a
// folder, so the data folder stays exactly as it was. A file that is missing reads as empty; a file that
// cannot be read or parsed stops the migration (with the file's name, never its content).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { CLIP_ID_RE } from '../clips/mp4-jobs.js';
import { cleanNote } from '../clips/export-notes.js';
import { PACK_ID_RE } from '../evidence/pack-id.js';
import { ID_RE, NVR_RE } from '../repos/settings-rules.js';
import { parseStoredViews } from '../views.js';
import { parseStoredTours } from '../tours.js';
import { versionOr1 } from '../repos/list-version.js';

/** How old a temp file may be before it counts as a crash leftover rather than a running app. */
export const FRESH_TEMP_MS = 10 * 60_000;
const TEMP_RE = /\.tmp$/;
const MAX_SCAN_DEPTH = 4;

/**
 * @typedef {{ id: string, bytes: number|null, createdAt: string|null, note: import('../clips/export-notes.js').ExportNote|null }} ClipSource
 * @typedef {{ nvrId: string, changes: object[], snapshots: object[] }} SettingsSource  changes newest first
 * @typedef {{
 *   recorders: Record<string, any>[],
 *   views: { items: readonly object[], version: number },
 *   tours: { items: readonly object[], version: number },
 *   bookmarks: Record<string, any>[],
 *   clips: ClipSource[],
 *   evidence: Record<string, any>[],
 *   settings: SettingsSource[],
 *   liveAlerts: Record<string, object>,
 * }} Sources
 */

/** A file that could not be read: the name is given, the content never is. */
export class SourceError extends Error {
  /** @param {string} file @param {string} why */
  constructor(file, why) { super(`${file}: ${why}`); this.name = 'SourceError'; }
}

/** The parsed JSON of a file, or `fallback` when it is missing. */
async function readJson(file, fallback) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw new SourceError(file, `cannot be read (${err?.code ?? 'error'})`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceError(file, 'is not valid JSON');
  }
}

/** The names in a folder, or [] when it is missing. */
async function namesIn(dir) {
  try {
    return (await fs.readdir(dir)).sort();
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw new SourceError(dir, `cannot be listed (${err?.code ?? 'error'})`);
  }
}

/** A list file as the JSON list repositories read it ({ <key>: [...], version }). */
async function readList(file, key, parse) {
  const data = await readJson(file, null);
  if (data === null) return { items: Object.freeze([]), version: versionOr1(undefined) };
  const parsed = parse(data?.[key]);
  if (!parsed.ok) throw new SourceError(file, `does not hold valid ${key}`);
  return { items: parsed.value, version: versionOr1(data?.version) };
}

async function readRecorders(file) {
  const data = await readJson(file, { nvrs: [] });
  if (!Array.isArray(data?.nvrs)) throw new SourceError(file, 'has no "nvrs" list');
  return data.nvrs.map((n) => ({ ...n }));
}

async function readBookmarks(file) {
  const data = await readJson(file, { bookmarks: [] });
  if (!Array.isArray(data?.bookmarks)) throw new SourceError(file, 'has no "bookmarks" list');
  return data.bookmarks.map((b) => ({ ...b }));
}

/** Every saved video (<id>.mp4) and every export note, by clip id. */
async function readClips(clipsDir, notesDir) {
  const files = new Map();
  for (const name of await namesIn(clipsDir)) {
    const id = name.endsWith('.mp4') ? name.slice(0, -4) : null;
    if (!id || !CLIP_ID_RE.test(id)) continue;
    const st = await fs.stat(path.join(clipsDir, name));
    files.set(id, { bytes: st.size, createdAt: st.mtime.toISOString() });
  }
  const notes = new Map();
  for (const name of await namesIn(notesDir)) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : null;
    if (!id || !CLIP_ID_RE.test(id)) continue;
    const note = cleanNote(await readJson(path.join(notesDir, name), null));
    if (note) notes.set(id, note);
  }
  const ids = [...new Set([...files.keys(), ...notes.keys()])].sort();
  return ids.map((id) => ({ id, bytes: files.get(id)?.bytes ?? null, createdAt: files.get(id)?.createdAt ?? null, note: notes.get(id) ?? null }));
}

async function readEvidence(dir) {
  const records = [];
  for (const name of await namesIn(dir)) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : null;
    if (!id || !PACK_ID_RE.test(id)) continue;
    const record = await readJson(path.join(dir, name), null);
    if (record && typeof record === 'object') records.push({ ...record, id });
  }
  return records;
}

async function readSettings(dir) {
  const out = [];
  for (const nvrId of await namesIn(dir)) {
    if (!NVR_RE.test(nvrId)) continue;
    const changes = await readJson(path.join(dir, nvrId, 'changes.json'), []);
    if (!Array.isArray(changes)) throw new SourceError(path.join(dir, nvrId, 'changes.json'), 'is not a list');
    const snapsDir = path.join(dir, nvrId, 'snapshots');
    const snapshots = [];
    for (const name of (await namesIn(snapsDir)).reverse()) {
      const snap = name.endsWith('.json') ? await readJson(path.join(snapsDir, name), null) : null;
      if (snap && ID_RE.test(String(snap.id))) snapshots.push(snap);
    }
    out.push({ nvrId, changes: changes.filter((c) => ID_RE.test(String(c?.id))), snapshots });
  }
  return out;
}

/**
 * Everything the migration moves.
 * @param {{ dataDir: string, clipsDir?: string }} where clipsDir: NVR_APP_CLIPS_DIR when it is set
 * @returns {Promise<Sources>}
 */
export async function readSources({ dataDir, clipsDir = path.join(dataDir, 'clips') }) {
  const at = (...parts) => path.join(dataDir, ...parts);
  const liveAlerts = await readJson(at('live-alerts.json'), {});
  if (!liveAlerts || typeof liveAlerts !== 'object' || Array.isArray(liveAlerts)) throw new SourceError(at('live-alerts.json'), 'is not an object');
  return {
    recorders: await readRecorders(at('nvrs.json')),
    views: await readList(at('views.json'), 'views', parseStoredViews),
    tours: await readList(at('tours.json'), 'tours', parseStoredTours),
    bookmarks: await readBookmarks(at('bookmarks.json')),
    clips: await readClips(clipsDir, at('evidence', 'export-notes')),
    evidence: await readEvidence(at('evidence')),
    settings: await readSettings(at('settings-backups')),
    liveAlerts: Object.fromEntries(Object.entries(liveAlerts).filter(([id]) => NVR_RE.test(id))),
  };
}

/**
 * Temp files written in the last FRESH_TEMP_MS: a sign the app is still running and writing.
 * @param {string} dataDir @param {number} nowMs @returns {Promise<number>}
 */
export async function countFreshTempFiles(dataDir, nowMs) {
  let fresh = 0;
  const walk = async (dir, depth) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < MAX_SCAN_DEPTH) await walk(full, depth + 1);
      else if (entry.isFile() && TEMP_RE.test(entry.name)) {
        const st = await fs.stat(full).catch(() => null);
        if (st && nowMs - st.mtimeMs < FRESH_TEMP_MS) fresh += 1;
      }
    }
  };
  await walk(dataDir, 0);
  return fresh;
}
