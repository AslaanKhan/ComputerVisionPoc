// "Watch from anywhere" on the desktop app's engine (src/server-link). On our server these answer that
// it is not set up: only a PC on the recorder's own network can do this.
//   GET    /api/nvrs/<id>/server-link   what the recorder connects to now
//   POST   /api/nvrs/<id>/server-link   { address, port, deviceId, key?, confirm: true }
//   DELETE /api/nvrs/<id>/server-link   puts the earlier settings back
//   POST   /api/nvrs/<id>/server-link/restart   { confirm: true }   restarts the recorder
import { IsapiError } from '../isapi/client.js';
import { fail, ok, readJson } from './http-utils.js';
import { recorderParam } from './resolvers.js';

const STATUS = Object.freeze({
  VALIDATION: 400, NOT_FOUND: 404, NOT_SUPPORTED: 409, BUSY: 409, REJECTED: 409, NOT_APPLIED: 409, NOT_SAME: 409, AUTH_FAILED: 409, FORBIDDEN: 409, UNREACHABLE: 504, TIMEOUT: 504,
});
const NO_RIGHTS = "The recorder's user isn't allowed to change its settings. Use the recorder's admin user, or give this user permission to change settings.";

/** @param {{ store: object, serverLink: ReturnType<typeof import('../server-link/index.js').createServerLink>|null }} deps */
export function serverLinkRoutes({ store, serverLink }) {
  const LINK = /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/server-link$/;
  const RESTART = /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/server-link\/restart$/;
  const confirmed = async (req) => {
    const body = await readJson(req);
    if (body?.confirm !== true) throw new IsapiError('VALIDATION', 'Confirm the change first.');
    return body;
  };
  const route = (method, perm, handler, pattern = LINK) => ({
    method, pattern, access: { perm, resource: recorderParam('id') },
    handler: async (ctx) => {
      const nvr = await store.get(ctx.params.id);
      if (!nvr) return fail(ctx.res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
      if (!serverLink) return fail(ctx.res, 409, 'This is done from the desktop app, on the same network as the recorder.', { code: 'NOT_SUPPORTED' });
      try {
        return ok(ctx.res, await handler(nvr, ctx));
      } catch (err) {
        if (!(err instanceof IsapiError)) throw err;
        return fail(ctx.res, STATUS[err.code] ?? 502, err.code === 'FORBIDDEN' ? NO_RIGHTS : err.message, { code: err.code });
      }
    },
  });
  return [
    route('GET', 'settings.read', (nvr) => serverLink.read(nvr)),
    route('POST', 'settings.write', async (nvr, { req }) => serverLink.connect(nvr, await confirmed(req))),
    route('POST', 'settings.write', async (nvr, { req }) => { await confirmed(req); return serverLink.restart(nvr); }, RESTART),
    route('DELETE', 'settings.write', (nvr) => serverLink.putBack(nvr)),
  ];
}
