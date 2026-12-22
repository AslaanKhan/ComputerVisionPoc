// Evidence packs (src/evidence): made from a saved recording, listed, downloaded as one zip and
// deleted. A pack holds the video, its SHA-256, an export certificate and, when asked, a copy
// with a visible watermark.
import { fail, ok, readJson } from './http-utils.js';
import { sendFile } from './send-file.js';
import { EvidenceError } from '../evidence/packs.js';
import { ORG, clipParam, evidenceItemParam, evidenceParam } from './resolvers.js';
import { filterItems } from './list-filter.js';
import { TenancyError } from '../tenancy/errors.js';
import { sendTenancyError } from './tenancy-route-kit.js';

const CLIP = '(?<clip>rec_[a-f0-9]{8}_\\d{1,5}_\\d{8}T\\d{6}_[a-f0-9]{6})';
const PACK = '(?<pack>ev_\\d{8}T\\d{6}_[a-f0-9]{8})';
const NO_PACKS = 'Evidence packs are not set up on this server.';
const STATUS = Object.freeze({ UNAVAILABLE: 503, BUSY: 409, LIMIT: 409, NOT_FOUND: 404, VALIDATION: 400 });
const MAX_BY_CHARS = 80;
const MAX_CAMERA_NAME_CHARS = 63;
const UNSAFE_RE = /[\x00-\x1f\x7f<>]/;

/** A short text from the page: trimmed, at most `max` characters, no control characters or angle brackets. */
function shortText(value, max, label) {
  if (value === undefined || value === null) return { value: '' };
  if (typeof value !== 'string') return { error: `${label} must be text.` };
  const text = value.trim();
  if (text.length > max) return { error: `${label}: up to ${max} characters.` };
  if (UNSAFE_RE.test(text)) return { error: `${label}: no angle brackets or control characters.` };
  return { value: text };
}

/**
 * POST /api/clips/:clip/evidence body: { watermark?: boolean, exportedBy?: string, cameraName?: string }.
 * @param {unknown} body @returns {{ value?: { watermark: boolean, exportedBy: string, cameraName: string }, error?: string }}
 */
export function validatePackRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { error: 'Send the pack details.' };
  const unknown = Object.keys(body).filter((k) => !['watermark', 'exportedBy', 'cameraName'].includes(k));
  if (unknown.length) return { error: `Not a pack detail: ${unknown[0].slice(0, 40)}.` };
  if (body.watermark !== undefined && typeof body.watermark !== 'boolean') return { error: 'watermark must be true or false.' };
  const by = shortText(body.exportedBy, MAX_BY_CHARS, 'Exported by');
  if (by.error) return { error: by.error };
  const camera = shortText(body.cameraName, MAX_CAMERA_NAME_CHARS, 'Camera name');
  if (camera.error) return { error: camera.error };
  return { value: Object.freeze({ watermark: body.watermark === true, exportedBy: by.value, cameraName: camera.value }) };
}

/**
 * @param {{ store: { get: (id: string) => object|null }, packs: Awaited<ReturnType<typeof import('../evidence/packs.js').createEvidencePacks>>|null }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function evidenceRoutes({ store, packs }) {
  const guarded = (handler) => async (ctx) => {
    if (!packs) return fail(ctx.res, 503, NO_PACKS, { code: 'UNAVAILABLE' });
    try {
      return await handler(ctx);
    } catch (err) {
      if (err instanceof EvidenceError) return fail(ctx.res, STATUS[err.code] ?? 409, err.message, { code: err.code });
      if (err instanceof TenancyError) return sendTenancyError(ctx.res, err); // the plan's storage (409 LIMIT_REACHED)
      throw err;
    }
  };

  async function list({ res, context }) {
    if (!packs) return ok(res, { available: false, reason: NO_PACKS, watermark: false, packs: [] });
    const visible = filterItems(context, 'evidence.read', packs.list(), (p) => ({ recorderId: p.nvrId, cameraNo: p.cameraNo }));
    return ok(res, { available: true, reason: '', watermark: packs.watermarkReady(), packs: visible });
  }

  async function create({ req, res, params }) {
    const request = validatePackRequest(await readJson(req));
    if (request.error) return fail(res, 400, request.error, { code: 'VALIDATION' });
    const nvrId = params.clip.split('_')[1];
    const pack = await packs.create({ clipId: params.clip, ...request.value, nvr: await store.get(nvrId) });
    return ok(res, pack, 202);
  }

  async function status({ res, params }) {
    const pack = packs.status(params.pack);
    return pack ? ok(res, pack) : fail(res, 404, 'That evidence pack does not exist.', { code: 'NOT_FOUND' });
  }

  async function file({ req, res, params }) {
    const found = await packs.file(params.pack);
    if (!found) return fail(res, 404, 'That evidence pack is not ready, or does not exist.', { code: 'NOT_FOUND' });
    return sendFile(req, res, found, { contentType: 'application/zip', downloadName: found.name });
  }

  async function remove({ res, params }) {
    if (!(await packs.remove(params.pack))) return fail(res, 404, 'That evidence pack does not exist.', { code: 'NOT_FOUND' });
    return ok(res, { id: params.pack, deleted: true });
  }

  return [
    { method: 'GET', pattern: /^\/api\/evidence$/, access: { perm: 'evidence.read', resource: ORG, filter: true }, handler: list },
    { method: 'POST', pattern: new RegExp(`^/api/clips/${CLIP}/evidence$`), access: { perm: 'evidence.create', resource: clipParam('clip') }, handler: guarded(create) },
    { method: 'GET', pattern: new RegExp(`^/api/evidence/${PACK}$`), access: { perm: 'evidence.read', resource: evidenceParam('pack', () => packs) }, handler: guarded(status) },
    { method: 'GET', pattern: new RegExp(`^/api/evidence/${PACK}/file$`), access: { perm: 'evidence.download', resource: evidenceItemParam('pack', () => packs) }, handler: guarded(file) }, // the pack itself: an evidence link reaches its own only
    { method: 'DELETE', pattern: new RegExp(`^/api/evidence/${PACK}$`), access: { perm: 'evidence.manage', resource: evidenceParam('pack', () => packs) }, handler: guarded(remove) },
  ];
}
