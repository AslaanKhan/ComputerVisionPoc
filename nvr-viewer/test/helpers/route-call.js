// Calls a route's handler the way the router does, with a JSON body and a request context, and keeps
// the answer (status, headers, parsed envelope). No sockets.
import { Readable } from 'node:stream';

/** A response double that keeps the status, headers and JSON body. */
export function fakeRes() {
  const headers = {};
  return {
    statusCode: 0, headers, body: null, headersSent: false,
    setHeader(name, value) { headers[name.toLowerCase()] = value; },
    getHeader(name) { return headers[name.toLowerCase()]; },
    writeHead(status, more = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [k, v] of Object.entries(more)) headers[k.toLowerCase()] = v;
    },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
}

/**
 * @param {{ method: string, pattern: RegExp, handler: Function }[]} routes
 * @param {string} method @param {string} path
 * @param {{ body?: unknown, rawBody?: string, headers?: Record<string, string>, context?: object }} [opts]
 * @returns {Promise<ReturnType<typeof fakeRes>>}
 */
export async function callRoute(routes, method, path, { body, rawBody, headers = { origin: 'https://nvr.example.com' }, context = {} } = {}) {
  const route = routes.find((r) => r.method === method && r.pattern.test(path));
  if (!route) throw new Error(`no route ${method} ${path}`);
  const text = rawBody ?? (body === undefined ? '' : JSON.stringify(body));
  const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), { method, headers, socket: { remoteAddress: '127.0.0.1' } });
  const res = fakeRes();
  const params = route.pattern.exec(path).groups ?? {};
  await route.handler({ req, res, params, url: new URL(`http://localhost${path}`), context: { ip: '203.0.113.200', now: Date.now(), ...context } });
  return res;
}
