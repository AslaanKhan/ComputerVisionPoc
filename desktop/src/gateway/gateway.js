// The app's own small web server, on this PC only. The windows open it; it shows the app's pages and
// answers their requests from our server, from the engine that talks to recorders on this network, or
// from both. The pages are the same ones the web app has.
//
// Only this app may use it: every request needs the token in a cookie the main process put in its own
// windows (HttpOnly), so no other program or browser on the PC gets in.
import http from 'node:http';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createAccount } from './account.js';
import { mayGoDirect, policyVersion, withLocalRecorders } from './capabilities.js';
import { createPairing } from './pairing.js';
import { createPcList } from './pc-lists.js';
import {
  directPerms, livePerms, mergedRecorders, recorderPath, renameIn, streamParts,
} from './recorders.js';

/** How long requests wait for the engine when the app starts. */
const ENGINE_WAIT_MS = 8000;
/** A stream that failed directly is tried directly again after this. */
const DIRECT_AGAIN_MS = 5 * 60_000;
/** While video comes straight from a recorder our server is asked this often whether it still may. */
const RIGHTS_MS = 60_000;
export const TOKEN_COOKIE = 'nvr_desktop';
const LOOPBACK = '127.0.0.1';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const POLICY_HEADER = 'x-nvr-policy';
const CLIP_RE = /^\/api\/clips\/(?:live|rec)_([a-f0-9]{8})_/;
const ITEM_RE = /^\/api\/(bookmarks|evidence)\/([A-Za-z0-9_]{1,64})(?:\/|$)/;

const digest = (text) => createHash('sha256').update(String(text), 'utf8').digest();
const sameToken = (a, b) => timingSafeEqual(digest(a), digest(b));
const cookieOf = (header, name) => String(header ?? '').split(';').map((p) => p.trim())
  .find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';

/** A request body, read whole. */
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const parse = (text) => { try { return text ? JSON.parse(text) : {}; } catch { return null; } };

/**
 * @param {{
 *   server: ReturnType<typeof import('./backend.js').createBackend>, jar: ReturnType<typeof import('./cookie-jar.js').createCookieJar>,
 *   engine: () => (ReturnType<typeof import('./backend.js').createBackend>|null),
 *   memory: { get: (key: string) => any, set: (key: string, value: unknown) => void },
 *   serveFile: (res: import('node:http').ServerResponse, pathname: string) => Promise<boolean>,
 *   validators: { views: Function, tours: Function },
 *   waitForEngine?: boolean,
 *   desktopApi?: ((ctx: object) => Promise<{ status: number, json: any }|null>)|null,
 *   info: () => object, token?: string, logger?: { warn: Function, error: Function }, pairingOptions?: object, rightsMs?: number,
 * }} deps
 *   engine: the engine on this PC, or null while it is not running; waitForEngine: it is starting now, so
 *   requests about recorders wait for engineStarted() (at most ENGINE_WAIT_MS); info: what /api/status says about the
 *   app; desktopApi: answers /api/desktop/… (start with Windows, updates, connecting a recorder to the server)
 */
export function createGateway({
  server, jar, engine, memory, serveFile, validators, desktopApi = null, waitForEngine = false, info, token = randomBytes(32).toString('base64url'),
  logger = { warn() {}, error() {} }, pairingOptions = {}, rightsMs = RIGHTS_MS,
}) {
  let localIds = Object.freeze([]);
  let localNvrs = Object.freeze([]);
  let serverPolicy = '';
  let engineCame = () => {};
  // The windows open before the engine runs: without this wait its recorders would first look lost.
  const engineFirst = waitForEngine ? new Promise((resolve) => { engineCame = resolve; setTimeout(resolve, ENGINE_WAIT_MS).unref?.(); }) : Promise.resolve();
  let serverReached = null;
  const pairing = createPairing({ server, engine, memory, ...pairingOptions });
  const shownLocalIds = () => localIds.filter((id) => !pairing.serverOf(id));
  const isLocal = (id) => localIds.includes(id);
  const account = createAccount({ server, memory, jar, shownLocalIds, onServer: (reached) => { serverReached = reached; }, onRights: () => endDirectNotAllowed() });
  const lists = Object.fromEntries(['views', 'tours'].map((key) => [key, createPcList({
    key, server, memory, serverOf: pairing.serverOf, isLocal: (id) => isLocal(id) && !pairing.serverOf(id), validate: validators[key],
  })]));

  // --- answers -------------------------------------------------------------------------------------

  const policyHeaders = () => ({ [POLICY_HEADER]: policyVersion(serverPolicy, shownLocalIds()) });
  const notePolicy = (headers) => { if (headers?.[POLICY_HEADER]) serverPolicy = String(headers[POLICY_HEADER]); };
  /** The server's answer headers, with the policy version the page compares made ours. */
  const headerChange = (headers) => {
    if (!headers[POLICY_HEADER]) return headers;
    notePolicy(headers);
    return { ...headers, ...policyHeaders() };
  };

  function send(res, { status, json, headers = {} }) {
    notePolicy(headers);
    const text = json === null || json === undefined ? '' : JSON.stringify(json);
    const kept = Object.fromEntries(['retry-after', 'etag'].filter((h) => headers[h]).map((h) => [h, headers[h]]));
    res.writeHead(status, {
      ...kept, ...(serverPolicy ? policyHeaders() : {}), 'cache-control': 'no-store',
      ...(text ? { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) } : {}),
    });
    res.end(text);
  }
  const ok = (data, status = 200) => ({ status, json: { success: true, data, error: null } });
  const fail = (status, code, error) => ({ status, json: { success: false, data: null, error, code } });
  const NO_ENGINE = () => fail(503, 'UNAVAILABLE', 'The part of this app that talks to recorders on this network is not running. Close the app and open it again.');

  // --- the recorders -------------------------------------------------------------------------------

  /** This PC's recorders, read again from the engine (kept as they were when it does not answer). */
  async function readLocal() {
    const got = await engine()?.call('GET', '/api/nvrs').catch(() => null);
    if (got?.json?.success) {
      localNvrs = Object.freeze(got.json.data);
      localIds = Object.freeze(localNvrs.map((n) => n.id));
      pairing.noteLocal(localNvrs);
    }
    return localNvrs;
  }

  async function listRecorders() {
    const [got, here] = await Promise.all([server.call('GET', '/api/nvrs').catch(() => null), readLocal()]);
    serverReached = got !== null;
    if (got?.status === 401) return got;
    // Not answering, or a passing fault: the list as last read, so this PC's direct ones stay on screen.
    // A refusal is an answer: nothing of the server's is shown then.
    const isPassing = !got || got.status >= 500 || got.status === 429;
    const serverNvrs = got?.json?.success ? got.json.data : isPassing ? memory.get('nvrs') ?? [] : [];
    if (!isPassing) memory.set('nvrs', serverNvrs);
    if (got && !got.json?.success && got.status < 500 && !here.length) return got;
    if (!isPassing) pairing.seen(serverNvrs, here);
    return { ...ok(mergedRecorders({ serverNvrs, localNvrs: here, pairing })), headers: got?.headers };
  }

  /** The local recorder to use for a server one now, when this person may have it directly; else null. */
  function directFor(serverId, perms) {
    if (!perms || !pairing.isDirect(serverId)) return null;
    return perms.every((perm) => mayGoDirect(account.capabilities(), serverId, perm)) ? pairing.localOf(serverId) : null;
  }

  const localPath = (url, from, to) => `${url.pathname.replace(from, to)}${url.search}`;

  /** The cameras of a server recorder: the server's list; the recorder's own while the server cannot give it. */
  async function camerasOf(url, id) {
    const got = await server.call('GET', url.pathname).catch(() => null);
    const localId = got?.json?.success || (got && got.status < 500) ? null : directFor(id, ['live.view']);
    const here = localId ? await engine()?.call('GET', localPath(url, id, localId)).catch(() => null) : null;
    if (!here?.json?.success) return got ?? unreachable();
    const doc = account.capabilities();
    const data = renameIn(here.json.data, localId, id);
    return ok({ ...data, cameras: data.cameras.map((c) => ({ ...c, uuid: null, mayPlay: mayGoDirect(doc, id, 'playback.view') })) });
  }

  async function healthOf(url, id) {
    const localId = pairing.isDirect(id) ? pairing.localOf(id) : null;
    const here = localId ? await engine()?.call('GET', localPath(url, id, localId)).catch(() => null) : null;
    if (here?.json?.data?.status === 'online') return here;
    if (localId) pairing.markDown(localId);
    return server.call('GET', url.pathname).catch(() => ok({ status: 'offline', code: 'OFFLINE', message: `${server.name} isn't answering.`, checkedAt: Date.now() }));
  }

  const unreachable = () => { serverReached = false; return fail(503, 'OFFLINE', `${server.name} isn't answering. Check this PC's connection, then try again.`); };

  async function aboutRecorder({ req, res, url }) {
    const { id, rest } = recorderPath(url.pathname);
    if (isLocal(id)) {
      if (!engine()) return send(res, NO_ENGINE());
      if (rest === '' && req.method !== 'GET') return changeLocal({ req, res, url });
      return engine().forward(req, res, url.pathname + url.search);
    }
    if (req.method === 'GET' && rest === '/cameras') return send(res, await camerasOf(url, id));
    if (req.method === 'GET' && rest === '/health') return send(res, await healthOf(url, id));
    // A play session goes on where it was opened: its name says which recorder that is.
    const session = streamParts(/^\/playback\/([^/]+)/.exec(rest)?.[1]);
    const localId = session ? (isLocal(session.id) ? session.id : null) : directFor(id, directPerms(rest));
    if (localId && engine()) return engine().forward(req, res, localPath(url, id, localId));
    return server.forward(req, res, url.pathname + url.search, { headerChange });
  }

  /** Editing or removing a recorder of this PC, and the list read again before the page asks for it. */
  async function changeLocal({ req, res, url }) {
    const text = await readBody(req);
    const got = await engine().call(req.method, url.pathname + url.search, { body: text ? parse(text) ?? {} : undefined });
    await readLocal();
    return send(res, got);
  }

  /** Adding by address is for this PC (only it is on that network); one that dials in is the server's. */
  async function addRecorder({ req, res, url }) {
    const text = await readBody(req);
    const body = parse(text);
    if (!body?.host) return server.forward(req, res, url.pathname, { body: text, headerChange });
    if (!engine()) return send(res, NO_ENGINE());
    const got = await engine().call('POST', url.pathname, { body });
    await readLocal();
    return send(res, got);
  }

  // --- lists that both sides hold ------------------------------------------------------------------

  /** Joins a list of both sides; what one side cannot say is left out. */
  async function joined(url, join) {
    const [there, here] = await Promise.all([
      server.call('GET', url.pathname + url.search).catch(() => null), engine()?.call('GET', url.pathname + url.search).catch(() => null),
    ]);
    if (!here?.json?.success) return there ?? unreachable();
    if (!there?.json?.success) return there && there.status === 401 ? there : here;
    return { ...ok(join(there.json.data, here.json.data)), headers: there.headers };
  }
  const JOINED = {
    '/api/clips': (a, b) => ({ ...b, ...a, available: a.available || b.available, clips: [...(a.clips ?? []), ...(b.clips ?? [])] }),
    '/api/bookmarks': (a, b) => ({ ...a, bookmarks: [...a.bookmarks, ...b.bookmarks] }),
    '/api/evidence': (a, b) => ({ ...a, available: a.available || b.available, packs: [...a.packs, ...b.packs] }),
  };

  /** Whether a saved item without a recorder in its id (a bookmark, an evidence pack) is this PC's. */
  async function isLocalItem(kind, id) {
    const got = await engine()?.call('GET', `/api/${kind}`).catch(() => null);
    return Boolean(got?.json?.data?.[kind === 'evidence' ? 'packs' : kind]?.some((x) => x.id === id));
  }

  /** The recorder a request's body names (a bookmark's nvrId, a player report's stream). */
  async function byBody({ req, res, url }) {
    const text = await readBody(req);
    const body = parse(text);
    const id = body?.nvrId ?? streamParts(body?.stream)?.id;
    const to = isLocal(id) && engine() ? engine() : server;
    return to.forward(req, res, url.pathname, { body: text, headerChange: to === server ? headerChange : undefined });
  }

  const canOnServer = (perm) => Boolean(account.capabilities()?.orgPerms?.includes(perm));

  async function status() {
    const [there, here] = await Promise.all([
      server.call('GET', '/api/status').catch(() => null), engine()?.call('GET', '/api/status').catch(() => null),
    ]);
    serverReached = there !== null;
    const a = there?.json?.data ?? null;
    const b = here?.json?.data ?? null;
    const media = { ...(a?.media ?? b?.media), running: Boolean(a?.media?.running || b?.media?.running) };
    return ok({ ...b, ...a, media, localRecorders: { enabled: true }, phoneLinks: [info().serverUrl], desktop: { ...info(), serverReached, canAddToServer: canOnServer('recorders.manage') } });
  }

  // --- routes --------------------------------------------------------------------------------------

  const readJsonBody = async (req) => parse(await readBody(req)) ?? {};
  /** Exact paths: "METHOD path" -> an answer. */
  const EXACT = {
    'GET /api/me': () => account.me(),
    'GET /api/me/capabilities': (c) => (c.url.search ? server.call('GET', c.url.pathname + c.url.search) : account.readCapabilities()),
    'PUT /api/me/active-org': async (c) => account.switchOrg(await readJsonBody(c.req)),
    'POST /api/auth/sign-out': () => account.signOut(),
    // Both need the browser to be on the server's own address, which this app's windows are not.
    'GET /api/auth/methods': () => ok({ passkeys: false, oidc: [] }),
    'GET /api/auth/oidc': () => ok({ providers: [] }),
    'GET /api/status': status,
    'GET /api/nvrs': listRecorders,
    'GET /api/views': () => lists.views.read(),
    'GET /api/tours': () => lists.tours.read(),
    'PUT /api/views': async (c) => lists.views.save(await readJsonBody(c.req), c.req.headers['if-match']),
    'PUT /api/tours': async (c) => lists.tours.save(await readJsonBody(c.req), c.req.headers['if-match']),
  };
  /** Exact paths that stream their answer themselves. */
  const PASSED = {
    'POST /api/nvrs': addRecorder, 'POST /api/nvrs/test': addRecorder,
    'POST /api/bookmarks': byBody, 'POST /api/live-stats': byBody, 'POST /api/live-presence': byBody,
  };
  const NEEDS_NO_SESSION = /^\/api\/(?:me$|auth\/|desktop\/|status$)/;

  async function route(ctx) {
    const { req, res, url } = ctx;
    const key = `${req.method} ${url.pathname}`;
    // Recorders of this PC are for someone signed in to our server too, also while it cannot be reached.
    const signedIn = account.isSignedIn();
    if (!signedIn && !NEEDS_NO_SESSION.test(url.pathname)) return server.forward(req, res, url.pathname + url.search, { headerChange });
    if (url.pathname.startsWith('/api/desktop/')) {
      const answer = await desktopApi?.({ ...ctx, signedIn, body: () => readJsonBody(req), gateway: api });
      return send(res, answer ?? fail(404, 'NOT_FOUND', 'Not found.'));
    }
    if (signedIn && !NEEDS_NO_SESSION.test(url.pathname)) await engineFirst;
    if (EXACT[key]) return send(res, await EXACT[key](ctx));
    if (PASSED[key]) return PASSED[key](ctx);
    if (req.method === 'GET' && JOINED[url.pathname]) return send(res, await joined(url, JOINED[url.pathname]));
    if (recorderPath(url.pathname)) return aboutRecorder(ctx);
    const clipOf = CLIP_RE.exec(url.pathname)?.[1];
    const item = ITEM_RE.exec(url.pathname);
    const local = clipOf ? isLocal(clipOf) : Boolean(item && localIds.length && await isLocalItem(item[1], item[2]));
    if (local && engine()) return engine().forward(req, res, url.pathname + url.search);
    return server.forward(req, res, url.pathname + url.search, { headerChange });
  }

  /** The player page and its scripts are the same on both sides: this PC's first, so they work offline. */
  async function playerFile({ req, res, url }) {
    const here = engine();
    if (here && (await here.call('GET', '/api/status').catch(() => null))?.json?.data?.media?.running) {
      return here.forward(req, res, url.pathname);
    }
    return server.forward(req, res, url.pathname);
  }

  // --- the HTTP server -----------------------------------------------------------------------------

  let port = 0;
  /** Only this app's windows: the right address, the token, and never another site's page. */
  function allowed(req) {
    if (req.headers.host !== `${LOOPBACK}:${port}`) return false;
    const { origin } = req.headers;
    if (origin !== undefined && origin !== `http://${LOOPBACK}:${port}`) return false;
    return sameToken(cookieOf(req.headers.cookie, TOKEN_COOKIE), token);
  }

  async function handle(req, res) {
    if (!allowed(req)) { res.writeHead(403).end(); return; }
    const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
    try {
      if (url.pathname.startsWith('/api/')) await route({ req, res, url });
      else if (url.pathname.startsWith('/media/')) await playerFile({ req, res, url });
      else if (req.method !== 'GET' || !(await serveFile(res, url.pathname))) send(res, fail(404, 'NOT_FOUND', 'Not found.'));
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      if (err?.code === 'OFFLINE') { serverReached = false; send(res, fail(503, 'OFFLINE', err.message)); return; }
      logger.error(`${req.method} ${url.pathname.replace(/[a-zA-Z0-9_-]{24,}/g, '…')}: ${err?.message ?? err}`);
      send(res, fail(err?.status ?? 500, 'INTERNAL', err?.status ? err.message : 'Something went wrong in the app. Try again.'));
    }
  }

  const refuse = (socket, line) => { if (!socket.destroyed) socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };

  /** Streams this PC could open but not play: through the server for a while, so trying again shows a picture. */
  const failedDirect = new Set();
  function directFailed(name) {
    if (failedDirect.has(name)) return;
    failedDirect.add(name);
    logger.warn(`${name}: the recorder's own video did not play here; it comes through the server for now.`);
    setTimeout(() => failedDirect.delete(name), DIRECT_AGAIN_MS).unref?.();
  }

  /** Sockets whose video comes straight from a recorder our server knows, with what that needs. */
  const directSockets = new Map();
  function noteDirect(socket, serverId, perms) {
    directSockets.set(socket, { serverId, perms });
    socket.on('close', () => directSockets.delete(socket));
  }
  /** A right taken away on our server also ends video that does not pass through it. */
  function endDirectNotAllowed() {
    const doc = account.isSignedIn() ? account.capabilities() : null;
    directSockets.forEach(({ serverId, perms }, socket) => {
      if (!perms.every((perm) => mayGoDirect(doc, serverId, perm))) socket.destroy();
    });
  }
  let rightsTimer = null;

  /** Live video and talk: the engine for this PC's recorders, else the server; direct first where it may be. */
  async function join(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
    if (!allowed(req) || !account.isSignedIn()) return refuse(socket, '403 Forbidden');
    await engineFirst;
    const stream = streamParts(url.searchParams.get('src'));
    const id = stream?.id ?? recorderPath(url.pathname)?.id;
    if (isLocal(id)) {
      // A play session of a recorder that is on our server too, opened directly.
      const behind = stream?.isPlayback ? pairing.serverOf(id) : null;
      if (behind) noteDirect(socket, behind, ['playback.view']);
      if (!(await engine()?.upgrade(req, socket, head, url.pathname + url.search))) refuse(socket, '502 Bad Gateway');
      return undefined;
    }
    const localId = stream && !stream.isPlayback && !failedDirect.has(stream.name) ? directFor(id, livePerms(stream.part)) : null;
    if (localId && await engine()?.upgrade(req, socket, head, (url.pathname + url.search).replace(id, localId), { onProblem: () => directFailed(stream.name) })) {
      noteDirect(socket, id, livePerms(stream.part));
      return undefined;
    }
    if (localId) pairing.markDown(localId);
    if (!(await server.upgrade(req, socket, head, url.pathname + url.search))) refuse(socket, '502 Bad Gateway');
    return undefined;
  }

  const httpServer = http.createServer(handle);
  /** Joined sockets are no longer the HTTP server's: kept here so closing the app ends them too. */
  const joinedSockets = new Set();
  httpServer.on('upgrade', (req, socket, head) => {
    joinedSockets.add(socket);
    socket.on('close', () => joinedSockets.delete(socket));
    join(req, socket, head).catch((err) => { logger.error(`live: ${err?.message}`); socket.destroy(); });
  });

  /** What the desktop routes need of the gateway. */
  const api = Object.freeze({
    server, engine, pairing, ok, fail, readLocal,
    localRecorder: (id) => localNvrs.find((n) => n.id === id) ?? null,
    capabilities: () => withLocalRecorders(account.capabilities(), shownLocalIds()),
    canOnServer,
    orgId: account.orgId,
    orgName: account.orgName,
    localRecorders: () => localNvrs,
  });

  return Object.freeze({
    ...api,
    token,
    /** @param {number} wanted  the port of last time (the page's own memory belongs to it); another when it is taken */
    async listen(wanted = 0) {
      const tryPort = (p) => new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(p, LOOPBACK, () => { httpServer.off('error', reject); resolve(httpServer.address().port); });
      });
      port = await tryPort(wanted).catch(() => tryPort(0));
      await readLocal();
      pairing.start().catch(() => undefined);
      rightsTimer = setInterval(() => { if (directSockets.size) account.readCapabilities().catch(() => undefined); }, rightsMs);
      rightsTimer.unref?.();
      return port;
    },
    /** The engine is up (it starts after the windows): its recorders are read at once. */
    async engineStarted() { await readLocal(); await pairing.checkAll(); engineCame(); },
    close() {
      pairing.stop();
      clearInterval(rightsTimer);
      httpServer.closeAllConnections();
      joinedSockets.forEach((socket) => socket.destroy());
      return new Promise((resolve) => { httpServer.close(() => resolve()); });
    },
  });
}
