import http from 'node:http';
import { createHash } from 'node:crypto';
import { DEVICE_INFO_XML, INPUTS_XML, JPEG_BYTES, STATUS_XML, STORAGE_XML, STREAMS_XML, TIME_XML } from './fixtures.js';

const md5 = (s) => createHash('md5').update(s).digest('hex');
const REALM = 'IP Camera(AA0000)';

export const DEFAULT_ROUTES = Object.freeze({
  '/ISAPI/System/deviceInfo': { type: 'application/xml', body: DEVICE_INFO_XML },
  '/ISAPI/ContentMgmt/InputProxy/channels': { type: 'application/xml', body: INPUTS_XML },
  '/ISAPI/ContentMgmt/InputProxy/channels/status': { type: 'application/xml', body: STATUS_XML },
  '/ISAPI/ContentMgmt/StreamingProxy/channels': { type: 'application/xml', body: STREAMS_XML },
  '/ISAPI/Streaming/channels/101/picture': { type: 'image/jpeg', body: JPEG_BYTES },
  '/ISAPI/ContentMgmt/Storage': { type: 'application/xml', body: STORAGE_XML },
  '/ISAPI/System/time': { type: 'application/xml', body: TIME_XML },
});

function parseAuth(header) {
  return Object.fromEntries([...header.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]*))/g)]
    .map(([, k, q, b]) => [k, q ?? b]));
}

/**
 * Starts a fake NVR that requires MD5 digest auth (computed independently of the app's code).
 * @param {{ username?: string, password?: string, routes?: Record<string, {type: string, body: string|Buffer}> }} [opts]
 */
export async function startMockNvr({ username = 'admin', password = 'S3cret!pass', routes = DEFAULT_ROUTES } = {}) {
  const nonce = 'abc123nonce';
  const stats = { requests: 0, failedLogins: 0 };

  const isAuthorized = (req) => {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Digest ')) return false;
    const a = parseAuth(header);
    const ha1 = md5(`${username}:${REALM}:${password}`);
    const ha2 = md5(`${req.method}:${a.uri}`);
    const expected = md5(`${ha1}:${a.nonce}:${a.nc}:${a.cnonce}:${a.qop}:${ha2}`);
    const valid = a.username === username && a.nonce === nonce && a.uri === req.url && a.response === expected;
    if (!valid) stats.failedLogins += 1;
    return valid;
  };

  const server = http.createServer((req, res) => {
    stats.requests += 1;
    if (!isAuthorized(req)) {
      res.writeHead(401, [
        ['WWW-Authenticate', `Digest qop="auth", realm="${REALM}", nonce="${nonce}", stale="FALSE"`],
        ['WWW-Authenticate', `Basic realm="${REALM}"`],
      ]);
      res.end();
      return;
    }
    const route = routes[req.url];
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      res.end('<ResponseStatus><statusCode>4</statusCode><statusString>Invalid Operation</statusString></ResponseStatus>');
      return;
    }
    res.writeHead(route.status ?? 200, { 'Content-Type': route.type });
    res.end(route.body);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    stats,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Returns a TCP port on 127.0.0.1 that nothing is listening on. */
export async function closedPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
