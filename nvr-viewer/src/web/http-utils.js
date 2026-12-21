const MAX_JSON_BYTES = 64 * 1024;

export class BodyError extends Error {}

/**
 * Sends the standard envelope: { success, data, error }.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {{ success: boolean, data: unknown, error: string|null, code?: string, details?: string[] }} payload
 */
export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** @param {import('node:http').ServerResponse} res @param {unknown} data @param {number} [status] */
export const ok = (res, data, status = 200) => sendJson(res, status, { success: true, data, error: null });

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} error
 * @param {{ code?: string, details?: string[] }} [extra]
 */
export const fail = (res, status, error, extra = {}) => sendJson(res, status, { success: false, data: null, error, ...extra });

/**
 * Reads a JSON request body with a size limit.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<unknown>}
 */
export async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) throw new BodyError('Request body is too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BodyError('Request body is not valid JSON.');
  }
}

/**
 * @typedef {{ method: string, pattern: RegExp,
 *   handler: (ctx: { req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse,
 *   params: Record<string, string>, url: URL }) => Promise<void> }} Route
 */

/** A HEAD request is answered by the GET route (GET handlers only read; Node leaves out the body). */
const matchesMethod = (routeMethod, method) => routeMethod === method || (method === 'HEAD' && routeMethod === 'GET');

/**
 * @param {Route[]} routes
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => Promise<boolean>}
 */
export function createRouter(routes) {
  return async (req, res, url) => {
    const route = routes.find((r) => matchesMethod(r.method, req.method) && r.pattern.test(url.pathname));
    if (!route) return false;
    const params = route.pattern.exec(url.pathname).groups ?? {};
    await route.handler({ req, res, params, url });
    return true;
  };
}
