// The installer's raw command (RPC) console: POST /api/nvrs/<id>/rpc. Off unless the server was
// started with NVR_APP_RPC_CONSOLE=1. When on, only read commands are sent (rpc-read-only.js), and
// a change is refused before any session is opened, with the same answer as other CP Plus writes.
import { IsapiError } from '../isapi/client.js';
import { NOT_OBSERVED_CODE, NOT_OBSERVED_REASON } from '../drivers/observed-commands.js';
import { isReadOnlyRpc } from '../drivers/rpc-read-only.js';
import { fail, ok, readJson } from './http-utils.js';
import { PLATFORM } from './resolvers.js';

const MAX_METHOD_CHARS = 128;
const OFF = 'The command console is turned off on this server (start it with NVR_APP_RPC_CONSOLE=1 to use it).';

/** The body's params: an object, a JSON text, or nothing. @returns {{ value?: unknown, error?: string }} */
function readParams(raw) {
  if (raw === undefined || raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string') return { value: raw };
  try { return { value: JSON.parse(raw) }; } catch { return { error: 'params must be valid JSON, or empty.' }; }
}

/**
 * @param {{ findNvr: (res: object, id: string) => object|null, service: { rpc: Function },
 *   sendIsapiError: (res: object, err: unknown) => void, enabled: boolean }} deps
 * @returns {import('./http-utils.js').Route}
 */
export function rpcRoute({ findNvr, service, sendIsapiError, enabled }) {
  return {
    method: 'POST', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/rpc$/,
    // The access layer refuses first when the legacy features have the console off (same answer);
    // the handler still checks the flag itself.
    // Audited as recorder.rpc with the method name only: never its params, the reply or any credential.
    access: { perm: 'platform.diagnostics', resource: PLATFORM, feature: 'tools.rpcConsole', whenOff: Object.freeze({ status: 404, code: 'NOT_FOUND', error: OFF }), audit: 'recorder.rpc', write: false }, // asks the recorder; nothing stored here changes
    handler: async ({ req, res, params, context }) => {
      if (!enabled) return fail(res, 404, OFF, { code: 'NOT_FOUND' });
      const nvr = await findNvr(res, params.id);
      if (!nvr) return undefined;
      const body = await readJson(req);
      const method = typeof body?.method === 'string' ? body.method.trim() : '';
      if (!method || method.length > MAX_METHOD_CHARS || !/^[\w.]+$/.test(method)) {
        return fail(res, 400, 'Enter a method name like "magicBox.getDeviceType" (letters, digits and dots).', { code: 'VALIDATION' });
      }
      context?.noteAudit?.({ recorderId: params.id, method });
      const rpcParams = readParams(body.params);
      if (rpcParams.error) return fail(res, 400, rpcParams.error, { code: 'VALIDATION' });
      try {
        if (!isReadOnlyRpc(method)) throw new IsapiError(NOT_OBSERVED_CODE, NOT_OBSERVED_REASON);
        const reply = await service.rpc(nvr, method, rpcParams.value, { secure: body.secure === true });
        return ok(res, { method, reply });
      } catch (err) {
        return sendIsapiError(res, err);
      }
    },
  };
}
