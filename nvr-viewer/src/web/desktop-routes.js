// The desktop app for people signed in here:
//   GET /api/desktop-app            { version, size, sha256, signature, notes?, notesSignature? }, or null when this server offers none
//   GET /api/desktop-app/download   the installer
import { fail, ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { sendFile } from './send-file.js';

/** @param {{ release: ReturnType<typeof import('../desktop-release.js').createDesktopRelease>|null }} deps */
export function desktopRoutes({ release }) {
  const current = async () => (release ? release.current() : null);
  return [
    {
      method: 'GET', pattern: /^\/api\/desktop-app$/, access: SIGNED_IN,
      handler: async ({ res }) => {
        const got = await current();
        ok(res, got && { version: got.version, size: got.size, sha256: got.sha256, signature: got.signature,
          ...(got.notes ? { notes: got.notes, notesSignature: got.notesSignature } : {}) });
      },
    },
    {
      method: 'GET', pattern: /^\/api\/desktop-app\/download$/, access: SIGNED_IN,
      handler: async ({ req, res }) => {
        const got = await current();
        if (!got) return fail(res, 404, 'The desktop app is not offered on this server yet.', { code: 'NOT_FOUND' });
        return sendFile(req, res, got, { contentType: 'application/octet-stream', downloadName: got.file });
      },
    },
  ];
}
