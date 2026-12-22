// Changing recorder settings with backup, read-back and undo (src/settings-change). Answers are
// summaries only: the saved documents never leave the server.
//   GET  /api/nvrs/<id>/editable[?camera=n]        fields, and their current values when asked (?values=1)
//   POST /api/nvrs/<id>/changes                    { field, camera?, value, confirm? }
//   GET  /api/nvrs/<id>/changes[/<change>]         recent changes / one (status while reconnecting)
//   POST /api/nvrs/<id>/changes/<change>/undo      { confirm? }
//   GET  /api/nvrs/<id>/settings-backups           whole-settings backups
//   POST /api/nvrs/<id>/settings-backups           take one now
//   POST /api/nvrs/<id>/settings-backups/<b>/restore { confirm? }
import { IsapiError } from '../isapi/client.js';
import { fail, ok, readJson } from './http-utils.js';
import { recorderParam } from './resolvers.js';

const ID = '(?<id>[a-f0-9]{8})';
const CHANGE = '(?<change>[a-z0-9-]{6,40})';
const STATUS = Object.freeze({
  VALIDATION: 400, CONFIRM_REQUIRED: 409, CONFLICT: 409, DEVICE_CHANGED: 409, BUSY: 409, NOT_SUPPORTED: 409, REJECTED: 409, NOT_APPLIED: 409,
  NOT_FOUND: 404, UNREACHABLE: 504, TIMEOUT: 504,
});
const MAX_CAMERA = 256;

function sendError(res, err) {
  if (!(err instanceof IsapiError)) throw err;
  return fail(res, STATUS[err.code] ?? 502, err.message, { code: err.code, ...(err.warning ? { warning: err.warning } : {}), ...(err.parts ? { parts: err.parts } : {}) });
}

const cameraOf = (value) => {
  if (value === undefined || value === null || value === '' || value === 0) return 0;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= MAX_CAMERA ? n : null;
};

/**
 * @param {{ store: object, changes: ReturnType<typeof import('../settings-change/index.js').createSettingsChangeService>|null,
 *   cameraNos: (nvr: object) => Promise<number[]> }} deps
 */
export function settingsChangeRoutes({ store, changes, cameraNos }) {
  const withNvr = (handler) => async (ctx) => {
    const nvr = await store.get(ctx.params.id);
    if (!nvr) return fail(ctx.res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    if (!changes) return fail(ctx.res, 409, 'Changing settings is not set up on this server.', { code: 'NOT_SUPPORTED' });
    try {
      return await handler({ ...ctx, nvr });
    } catch (err) {
      return sendError(ctx.res, err);
    }
  };

  async function editable({ res, url, nvr }) {
    const camera = cameraOf(url.searchParams.get('camera'));
    if (camera === null) return fail(res, 400, 'camera must be a camera number.', { code: 'VALIDATION' });
    const reason = changes.reasonOff(nvr);
    const fields = changes.fields(nvr).filter((f) => f.scope === (camera ? 'camera' : 'recorder'));
    const values = !reason && url.searchParams.get('values') === '1' ? await changes.values(nvr, { cameraNo: camera }) : {};
    return ok(res, { reason, fields, values });
  }

  async function change({ req, res, nvr }) {
    const body = await readJson(req);
    const camera = cameraOf(body?.camera);
    if (camera === null) return fail(res, 400, 'camera must be a camera number.', { code: 'VALIDATION' });
    if (typeof body?.field !== 'string') return fail(res, 400, 'Say which setting to change.', { code: 'VALIDATION' });
    const result = await changes.change(nvr, { field: body.field, cameraNo: camera, value: body.value, confirm: body.confirm === true });
    return ok(res, result, 201);
  }

  async function one({ res, params, nvr }) {
    const found = await changes.get(nvr, params.change);
    return found ? ok(res, found) : fail(res, 404, 'That change is not known.', { code: 'NOT_FOUND' });
  }

  async function undo({ req, res, params, nvr }) {
    const body = await readJson(req);
    return ok(res, await changes.undo(nvr, params.change, { confirm: body?.confirm === true }));
  }

  async function backup({ res, nvr }) {
    return ok(res, await changes.backup(nvr, { cameraNos: await cameraNos(nvr) }), 201);
  }

  async function restore({ req, res, params, nvr }) {
    const body = await readJson(req);
    return ok(res, await changes.restore(nvr, params.change, { confirm: body?.confirm === true }));
  }

  const base = `^/api/nvrs/${ID}`;
  return [
    { method: 'GET', pattern: new RegExp(`${base}/editable$`), access: { perm: 'settings.read', resource: recorderParam('id') }, handler: withNvr(editable) },
    { method: 'POST', pattern: new RegExp(`${base}/changes$`), access: { perm: 'settings.write', resource: recorderParam('id') }, handler: withNvr(change) },
    { method: 'GET', pattern: new RegExp(`${base}/changes$`), access: { perm: 'settings.read', resource: recorderParam('id') }, handler: withNvr(async ({ res, nvr }) => ok(res, { changes: await changes.list(nvr) })) },
    { method: 'GET', pattern: new RegExp(`${base}/changes/${CHANGE}$`), access: { perm: 'settings.read', resource: recorderParam('id') }, handler: withNvr(one) },
    { method: 'POST', pattern: new RegExp(`${base}/changes/${CHANGE}/undo$`), access: { perm: 'settings.write', resource: recorderParam('id') }, handler: withNvr(undo) },
    { method: 'GET', pattern: new RegExp(`${base}/settings-backups$`), access: { perm: 'settings.read', resource: recorderParam('id') }, handler: withNvr(async ({ res, nvr }) => ok(res, { backups: await changes.backupsOf(nvr) })) },
    { method: 'POST', pattern: new RegExp(`${base}/settings-backups$`), access: { perm: 'settings.backup', resource: recorderParam('id') }, handler: withNvr(backup) },
    { method: 'POST', pattern: new RegExp(`${base}/settings-backups/${CHANGE}/restore$`), access: { perm: 'settings.restore', resource: recorderParam('id') }, handler: withNvr(restore) },
  ];
}
