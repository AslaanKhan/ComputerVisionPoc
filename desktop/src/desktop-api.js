// What the app's own settings screen asks for (/api/desktop/…): only the app has these.
import { MODES } from './updates.js';

/**
 * @param {{ info: () => object, engineState: () => { running: boolean, reason: string },
 *   login: { get: () => boolean, set: (on: boolean) => void }, openWindow: () => void,
 *   updates: ReturnType<typeof import('./updates.js').createUpdates>|null,
 *   whatsNew?: ReturnType<typeof import('./whats-new.js').createWhatsNew>|null,
 *   troubleshooter?: ReturnType<typeof import('./troubleshoot.js').createTroubleshooter>|null,
 *   openLogs?: () => void, restart?: () => void,
 *   publish: ((ctx: object, parts: string[]) => Promise<object|null>)|null }} deps
 *   login: starting with Windows; publish: connecting a recorder of this PC to the server ("Watch from anywhere")
 */
export function createDesktopApi({ info, engineState, login, openWindow, updates = null, whatsNew = null, troubleshooter = null,
  openLogs = () => {}, restart = () => {}, publish = null }) {
  return async (ctx) => {
    const { req, url, gateway, signedIn } = ctx;
    const { ok, fail, pairing } = gateway;
    const parts = url.pathname.slice('/api/desktop/'.length).split('/').filter(Boolean);
    const key = `${req.method} ${parts.join('/')}`;
    if (key === 'GET state') {
      const recorders = signedIn ? gateway.localRecorders().map((n) => ({ ...n, serverId: pairing.serverOf(n.id), loginRefused: pairing.isRefused(n.id) })) : [];
      return ok({ ...info(), startWithWindows: login.get(), engine: engineState(), update: updates?.state() ?? null, whatsNew: whatsNew?.unseen() ?? null, recorders });
    }
    // Also before signing in: that is when it may be needed most. They tell nothing about anyone.
    if (key === 'GET check' && troubleshooter) return ok(await troubleshooter.run());
    if (key === 'POST logs') { openLogs(); return ok({}); }
    if (key === 'POST restart') { restart(); return ok({}); }
    if (!signedIn) return fail(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    if (key === 'PUT settings') {
      const { startWithWindows, updateMode } = await ctx.body();
      if (updateMode !== undefined) {
        if (!updates || !MODES.includes(updateMode)) return fail(400, 'VALIDATION', 'Choose when updates are installed.');
        updates.setMode(updateMode);
      } else {
        if (typeof startWithWindows !== 'boolean') return fail(400, 'VALIDATION', 'Choose on or off.');
        login.set(startWithWindows);
      }
      return ok({ startWithWindows: login.get(), update: updates?.state() ?? null });
    }
    if (key === 'POST window') { openWindow(); return ok({}); }
    if (key === 'POST updates/check' && updates) return ok(await updates.check());
    if (key === 'POST updates/install' && updates) return ok(await updates.install());
    if (key === 'GET whats-new' && whatsNew) return ok({ notes: whatsNew.all() });
    if (key === 'POST whats-new/seen' && whatsNew) { whatsNew.markSeen(); return ok({}); }
    if (key === 'POST search') {
      const engine = gateway.engine();
      return engine ? engine.call('POST', '/api/local-search', { body: { ranges: (await ctx.body())?.ranges ?? [] } }) : fail(503, 'UNAVAILABLE', 'The part of this app that talks to recorders on this network is not running.');
    }
    if (parts[0] === 'recorders' && publish) return publish(ctx, parts.slice(1));
    return null;
  };
}
