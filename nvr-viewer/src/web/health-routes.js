// Recorder health and camera settings, read only: what the "Health and settings" window shows.
// Every answer comes from GET-type reads; nothing on the recorder is changed or subscribed to.
import { fail, ok } from './http-utils.js';
import { MAX_CAMERA_NO } from '../recordings/validate.js';
import { cameraParam, recorderParam } from './resolvers.js';

const ID = '(?<id>[a-f0-9]{8})';

/** An AbortSignal that fires when the browser goes away before the answer. */
function abortOnDisconnect(res) {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}

/**
 * @param {{ findNvr: (res: object, id: string) => object|null, service: object,
 *   sendIsapiError: (res: object, err: unknown) => void }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function healthRoutes({ findNvr, service, sendIsapiError }) {
  async function recorderHealth({ res, params }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    try {
      return ok(res, await service.getRecorderHealth(nvr, { signal: abortOnDisconnect(res) }));
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  async function cameraSettings({ res, params }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const cameraNo = Number(params.camera);
    if (!Number.isInteger(cameraNo) || cameraNo < 1 || cameraNo > MAX_CAMERA_NO) {
      return fail(res, 400, `Camera numbers go from 1 to ${MAX_CAMERA_NO}.`, { code: 'VALIDATION' });
    }
    try {
      return ok(res, await service.getCameraSettings(nvr, cameraNo, { signal: abortOnDisconnect(res) }));
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  return [
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/recorder-health$`), access: { perm: 'health.view', resource: recorderParam('id') }, handler: recorderHealth },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/camera-settings/(?<camera>\\d{1,3})$`), access: { perm: 'settings.read', resource: cameraParam('id', 'camera') }, handler: cameraSettings },
  ];
}
