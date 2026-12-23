// What the app's own settings screen asks for (/api/desktop/…): only the app has these.

/**
 * @param {{ info: () => object, engineState: () => { running: boolean, reason: string },
 *   login: { get: () => boolean, set: (on: boolean) => void }, openWindow: () => void,
 *   updates: { state: () => object, check: () => Promise<object>, install: () => Promise<object> }|null,
 *   publish: ((ctx: object, parts: string[]) => Promise<object|null>)|null }} deps
 *   login: starting with Windows; publish: connecting a recorder of this PC to the server ("Watch from anywhere")
 */
export function createDesktopApi({ info, engineState, login, openWindow, updates = null, publish = null }) {
  return async (ctx) => {
    const { req, url, gateway, signedIn } = ctx;
    const { ok, fail, pairing } = gateway;
    const parts = url.pathname.slice('/api/desktop/'.length).split('/').filter(Boolean);
    const key = `${req.method} ${parts.join('/')}`;
    if (key === 'GET state') {
      const recorders = signedIn ? gateway.localRecorders().map((n) => ({ ...n, serverId: pairing.serverOf(n.id), loginRefused: pairing.isRefused(n.id) })) : [];
      return ok({ ...info(), startWithWindows: login.get(), engine: engineState(), update: updates?.state() ?? null, recorders });
    }
    if (!signedIn) return fail(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    if (key === 'PUT settings') {
      const { startWithWindows } = await ctx.body();
      if (typeof startWithWindows !== 'boolean') return fail(400, 'VALIDATION', 'Choose on or off.');
      login.set(startWithWindows);
      return ok({ startWithWindows: login.get() });
    }
    if (key === 'POST window') { openWindow(); return ok({}); }
    if (key === 'POST updates/check' && updates) return ok(await updates.check());
    if (key === 'POST updates/install' && updates) return ok(await updates.install());
    if (key === 'POST search') {
      const engine = gateway.engine();
      return engine ? engine.call('POST', '/api/local-search', { body: {} }) : fail(503, 'UNAVAILABLE', 'The part of this app that talks to recorders on this network is not running.');
    }
    if (parts[0] === 'recorders' && publish) return publish(ctx, parts.slice(1));
    return null;
  };
}
