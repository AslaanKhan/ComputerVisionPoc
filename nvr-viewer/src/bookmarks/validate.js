// What a bookmark may hold, checked at the API boundary and again when the file is read back.
// A bookmark marks a moment (or a range) of one camera's recordings, with a note.
import { z } from 'zod';
import { parseClock } from '../recordings/clock.js';
import { plainIssues } from '../plain-issues.js';

export const MAX_NOTE_CHARS = 1000;
export const MAX_BOOKMARKS = 5000;
/** A marked range covers at most a day. */
export const MAX_RANGE_SECS = 24 * 3600;
/** One list answer holds at most this many. */
export const MAX_LIST = 500;
export const BOOKMARK_ID_RE = /^[a-f0-9]{12}$/;
const NVR_ID_RE = /^[a-f0-9]{8}$/;
const MAX_CAMERA_NO = 256;
/** Control characters other than tab and new line, and angle brackets. */
const UNSAFE_NOTE_RE = /[\x00-\x08\x0b-\x1f\x7f<>]/;

const clock = z.string().refine((t) => parseClock(t) !== null, 'must be a time like 2026-12-21T10:15:00');
const note = z.string().max(MAX_NOTE_CHARS * 2).transform((t) => t.replace(/\r\n?/g, '\n').trim())
  .refine((t) => t.length <= MAX_NOTE_CHARS, `up to ${MAX_NOTE_CHARS} characters`)
  .refine((t) => !UNSAFE_NOTE_RE.test(t), 'no angle brackets or control characters');

const rangeOk = (v) => v.end === null || v.end === undefined || (parseClock(v.end) > parseClock(v.start)
  && parseClock(v.end) - parseClock(v.start) <= MAX_RANGE_SECS);
const RANGE_ISSUE = { path: ['end'], message: 'must be after the start, and at most a day later' };

const createSchema = z.strictObject({
  nvrId: z.string().regex(NVR_ID_RE, 'must be a recorder id'),
  cameraNo: z.number().int('must be a whole number').min(1, 'must be 1 or more').max(MAX_CAMERA_NO, `must be ${MAX_CAMERA_NO} or less`),
  start: clock,
  end: clock.nullable().optional(),
  note: note.optional().default(''),
}).refine(rangeOk, RANGE_ISSUE);

const patchSchema = z.strictObject({
  start: clock.optional(),
  end: clock.nullable().optional(),
  note: note.optional(),
}).refine((v) => Object.keys(v).length > 0, 'nothing to change');

/** A stored bookmark, as the file holds it. */
export const storedSchema = z.strictObject({
  id: z.string().regex(BOOKMARK_ID_RE),
  nvrId: z.string().regex(NVR_ID_RE),
  cameraNo: z.number().int().min(1).max(MAX_CAMERA_NO),
  start: clock,
  end: clock.nullable(),
  note,
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
}).refine(rangeOk, RANGE_ISSUE);

/**
 * @param {unknown} body
 * @returns {{ ok: true, value: { nvrId: string, cameraNo: number, start: string, end: string|null, note: string } } | { ok: false, issues: import('../plain-issues.js').Issue[] }}
 */
export function validateNewBookmark(body) {
  const r = createSchema.safeParse(body ?? {});
  return r.success ? { ok: true, value: Object.freeze({ ...r.data, end: r.data.end ?? null }) } : { ok: false, issues: plainIssues(r.error) };
}

/** @param {unknown} body @returns {{ ok: true, value: object } | { ok: false, issues: import('../plain-issues.js').Issue[] }} */
export function validateBookmarkPatch(body) {
  const r = patchSchema.safeParse(body ?? {});
  return r.success ? { ok: true, value: Object.freeze({ ...r.data }) } : { ok: false, issues: plainIssues(r.error) };
}

/** Whether a changed bookmark still has a sound range. */
export const rangeIsValid = (b) => rangeOk(b);

/**
 * GET /api/bookmarks?nvr=&camera=&from=&to= (all optional; from/to keep bookmarks that overlap them).
 * @param {URLSearchParams} params
 * @returns {{ value?: { nvrId: string|null, cameraNo: number|null, from: number|null, to: number|null }, error?: string }}
 */
export function validateBookmarkQuery(params) {
  const nvr = params.get('nvr');
  if (nvr !== null && !NVR_ID_RE.test(nvr)) return { error: 'nvr must be a recorder id.' };
  const camera = params.get('camera');
  const cameraNo = camera === null ? null : Number(camera);
  if (camera !== null && (!/^\d{1,3}$/.test(camera) || cameraNo < 1 || cameraNo > MAX_CAMERA_NO)) return { error: 'camera must be a camera number.' };
  const fromText = params.get('from');
  const toText = params.get('to');
  const from = fromText === null ? null : parseClock(fromText);
  const to = toText === null ? null : parseClock(toText);
  if ((fromText !== null && from === null) || (toText !== null && to === null)) return { error: 'from and to must be times like 2026-12-21T00:00:00.' };
  if (from !== null && to !== null && to < from) return { error: 'to must be after from.' };
  return { value: Object.freeze({ nvrId: nvr, cameraNo, from, to }) };
}
