// A request path as it may be written to a log (spec §10.8): the secret in a guest link (/s/:token), an
// invitation (/api/invitations/:token) or the first-run setup link (/api/setup/:token) is replaced by ***.

const SECRET_SEGMENTS = Object.freeze([
  /^(\/s\/)[^/?]+/,
  /^(\/api\/invitations\/)[^/?]+/,
  /^(\/api\/setup\/)[^/?]+/,
]);

/**
 * @param {string} pathname
 * @returns {string}
 */
export function loggablePath(pathname) {
  const path = String(pathname ?? '');
  const re = SECRET_SEGMENTS.find((r) => r.test(path));
  return re ? path.replace(re, '$1***') : path;
}
