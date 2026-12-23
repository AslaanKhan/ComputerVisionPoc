import { isAccessDeclaration } from './access-constants.js';

const MAX_JSON_BYTES = 64 * 1024;
/**
 * For a list of places with their limits ("give access", an invitation): the largest list the services take,
 * MAX_PLACES (tenancy/access-shape.js) with every limit at its longest, is about 1.2 MB (measured).
 */
export const ACCESS_BODY = Object.freeze({ maxBytes: 2 * 1024 * 1024 });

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
 * A VALIDATION answer carries the standard details.issues [{path, message}] (spec §12.9): one that gives no
 * details gets its message as the one issue. Details a route gives are kept (the main app's forms read
 * their "field: message" list).
 */
const withIssues = (error, extra) => (extra.code === 'VALIDATION' && extra.details === undefined
  ? { ...extra, details: { issues: [{ path: '', message: error }] } } : extra);

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} error
 * @param {{ code?: string, details?: unknown }} [extra]
 */
export const fail = (res, status, error, extra = {}) => sendJson(res, status, { success: false, data: null, error, ...withIssues(error, extra) });

/** Bodies already read, so an access resolver and the handler can both read one (a body streams once). */
const readBodies = new WeakMap();

/**
 * Reads a JSON request body with a size limit. A second read of the same request gets the same
 * answer (or the same error).
 * @param {import('node:http').IncomingMessage} req
 * @param {{ maxBytes?: number }} [limit]  a larger body, for a route that needs one
 * @returns {Promise<unknown>}
 */
export function readJson(req, { maxBytes = MAX_JSON_BYTES } = {}) {
  if (!readBodies.has(req)) readBodies.set(req, parseBody(req, maxBytes));
  return readBodies.get(req);
}

/** Parsed bodies per request and parser, so an access resolver and its handler share one answer. */
const parsedBodies = new WeakMap();

/**
 * The request body read with `parse` (a route's own validator). Every read of the same request with
 * the same parser gets the same answer object, so the access layer judges what the handler acts on.
 * @template T @param {import('node:http').IncomingMessage} req @param {(body: unknown) => T} parse
 * @returns {Promise<T>}
 */
export function readParsed(req, parse) {
  if (!parsedBodies.has(req)) parsedBodies.set(req, new Map());
  const byParser = parsedBodies.get(req);
  if (!byParser.has(parse)) byParser.set(parse, readJson(req).then(parse));
  return byParser.get(parse);
}

/** @param {import('node:http').IncomingMessage} req @param {number} maxBytes @returns {Promise<unknown>} */
async function parseBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new BodyError('Request body is too large.');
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
 * @typedef {{ method: string, pattern: RegExp, access: import('./access-constants.js').RouteAccess,
 *   handler: (ctx: { req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse,
 *   params: Record<string, string>, url: URL }) => Promise<void> }} Route
 */

/** A HEAD request is answered by the GET route (GET handlers only read; Node leaves out the body). */
const matchesMethod = (routeMethod, method) => routeMethod === method || (method === 'HEAD' && routeMethod === 'GET');

/** Throws when a route has no access declaration (spec §9.1: the app must not start with one). */
function assertDeclared(routes) {
  const missing = routes.filter((r) => !isAccessDeclaration(r.access));
  if (missing.length) {
    const names = missing.map((r) => `${r.method} ${r.pattern}`).join(', ');
    throw new Error(`Every route needs an access declaration; missing on: ${names}`);
  }
}

/**
 * @param {Route[]} routes  each with an `access` declaration, or this throws
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => Promise<boolean>}
 */
export function createRouter(routes) {
  assertDeclared(routes);
  return async (req, res, url) => {
    const route = routes.find((r) => matchesMethod(r.method, req.method) && r.pattern.test(url.pathname));
    if (!route) return false;
    const params = route.pattern.exec(url.pathname).groups ?? {};
    await route.handler({ req, res, params, url });
    return true;
  };
}
