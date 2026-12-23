// The server's cookies, kept by the app and never given to the page: the page's requests go through
// the gateway, which adds them. There is one server, so names alone tell cookies apart.

const PAIR_RE = /^\s*([^=;\s]+)=([^;]*)/;
const MAX_AGE_RE = /;\s*max-age=(-?\d+)/i;

/**
 * @typedef {{ value: string, expiresAt: number|null }} Cookie
 * @param {{ saved?: Record<string, Cookie>, onChange?: (cookies: Record<string, Cookie>) => void, now?: () => number }} [opts]
 *   saved: what onChange gave last time (the app keeps it encrypted)
 */
export function createCookieJar({ saved = {}, onChange = () => {}, now = Date.now } = {}) {
  let cookies = Object.freeze({ ...saved });
  const isLive = (c) => c.expiresAt === null || c.expiresAt > now();
  const live = () => Object.entries(cookies).filter(([, c]) => isLive(c));
  const set = (next) => { cookies = Object.freeze(next); onChange(cookies); };

  return Object.freeze({
    /** @param {string|string[]|undefined} setCookie  an answer's Set-Cookie header(s) */
    store(setCookie) {
      const lines = [setCookie ?? []].flat();
      if (!lines.length) return;
      const next = lines.reduce((all, line) => {
        const pair = PAIR_RE.exec(line);
        if (!pair) return all;
        const maxAge = MAX_AGE_RE.exec(line);
        const { [pair[1]]: _old, ...rest } = all;
        if (maxAge && Number(maxAge[1]) <= 0) return rest;
        return { ...rest, [pair[1]]: Object.freeze({ value: pair[2], expiresAt: maxAge ? now() + Number(maxAge[1]) * 1000 : null }) };
      }, cookies);
      set(next);
    },
    /** The Cookie header to send, or '' with none. */
    header: () => live().map(([name, c]) => `${name}=${c.value}`).join('; '),
    /** Whether there is a session cookie (it may still have ended on the server). */
    hasSession: () => live().some(([name]) => name.endsWith('nvr_sid')),
    clear: () => set({}),
  });
}
