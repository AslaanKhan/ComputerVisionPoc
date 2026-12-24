import { authPauseMs } from '../auth-pause.js';
import { httpRequest, RequestError } from '../http/request.js';
import { formatHost } from '../http/host.js';
import { buildAuthorization, headerValues, newCnonce, parseChallenge, pickChallenge } from './digest.js';

/** @typedef {'UNREACHABLE'|'TIMEOUT'|'AUTH_FAILED'|'FORBIDDEN'|'NOT_FOUND'|'HTTP_ERROR'|'BAD_RESPONSE'|'CANCELLED'|'BUSY'} IsapiErrorCode */
/** @typedef {{ status: number, headers: object, rawHeaders: string[], body: Buffer }} IsapiResponse */
/**
 * @typedef {object} NvrConnection
 * @property {string} host
 * @property {number} httpPort
 * @property {boolean} useHttps
 * @property {string} username
 * @property {string} password
 */

export const ERROR_MESSAGES = Object.freeze({
  UNREACHABLE: "Couldn't reach the recorder. Check its address and that this computer is on the same network.",
  TIMEOUT: 'The recorder took too long to answer. Check the network connection to it and try again.',
  AUTH_FAILED: "The recorder didn't accept this username or password. Check them before trying again: several wrong tries lock the user for about 30 minutes.",
  FORBIDDEN: "This recorder user isn't allowed to do that. Sign in with an admin user, or ask the recorder's owner for access.",
  NOT_FOUND: "This recorder doesn't offer that feature.",
  HTTP_ERROR: 'The recorder returned an unexpected error. Try again in a moment.',
  BAD_RESPONSE: "The recorder sent an answer this app couldn't read. Try again in a moment.",
  CANCELLED: 'The request was cancelled.',
  BUSY: 'The recorder is already sending as many videos as this app allows; close one to watch another.',
});

/**
 * After these failures the client stops contacting the NVR for a while. A rejected
 * login is not retried at all for a minute, so an open app can never keep the NVR
 * user locked out.
 */
export const DEFAULT_COOLDOWNS_MS = Object.freeze({ AUTH_FAILED: 60_000, UNREACHABLE: 5_000, TIMEOUT: 5_000 });

/**
 * A recorder that was away this long has probably restarted. While it starts it answers, but refuses logins that
 * are right, and those count: several lock its user. So it is asked without a login first, then left alone a while.
 */
const AWAY_MS = 45_000;
const STARTING_MS = 60_000;
const STARTING = 'The recorder has just started. It is given a minute before signing in.';

export class IsapiError extends Error {
  /**
   * @param {IsapiErrorCode} code
   * @param {string} [message]
   * @param {number} [status]
   */
  constructor(code, message, status) {
    super(message || ERROR_MESSAGES[code]);
    this.name = 'IsapiError';
    this.code = code;
    this.status = status;
  }
}

function mapRequestError(err) {
  if (err instanceof RequestError) {
    throw new IsapiError(err.code === 'TIMEOUT' ? 'TIMEOUT' : 'UNREACHABLE');
  }
  throw err;
}

/** A refusal in full, for a log. */
const answerOf = (res) => (res.body ? res.body.toString('utf8') : '').replace(/\s+/g, ' ').slice(0, 600);

/** The recorder's own word for a refusal ("badXmlContent"), or ''. */
const reasonOf = (res) => /<(?:\w+:)?subStatusCode>\s*([\w .-]{1,60}?)\s*</.exec(res.body ? res.body.toString('utf8') : '')?.[1] ?? '';

function checkStatus(res) {
  if (res.status >= 200 && res.status < 300) return res;
  const location = String(res.headers?.location ?? '');
  if (res.status >= 300 && res.status < 400 && location.startsWith('https:')) {
    throw new IsapiError('HTTP_ERROR', 'This recorder only answers over HTTPS. Tick "Use HTTPS" and set the web port to 443.', res.status);
  }
  if (res.status === 401) throw new IsapiError('AUTH_FAILED', undefined, 401);
  if (res.status === 403) throw Object.assign(new IsapiError('FORBIDDEN', undefined, 403), { reason: reasonOf(res), answer: answerOf(res) });
  if (res.status === 404) throw new IsapiError('NOT_FOUND', undefined, 404);
  throw Object.assign(new IsapiError('HTTP_ERROR', `The recorder returned an unexpected error (code ${res.status}). Try again in a moment.`, res.status), { reason: reasonOf(res), answer: answerOf(res) });
}

/**
 * Creates an ISAPI client for one NVR. Requests are queued one at a time so digest
 * nonce counters stay in order; out-of-order requests can count as failed logins
 * and lock the NVR user.
 * @param {NvrConnection & { timeoutMs?: number, request?: typeof httpRequest }} options
 * @returns {{ get: (path: string) => Promise<IsapiResponse>, put: (path: string, xml: string) => Promise<IsapiResponse>, baseUrl: string }}
 */
export function createIsapiClient({
  host, httpPort, useHttps, username, password, timeoutMs = 8000, request = httpRequest,
  now = Date.now, cooldowns = DEFAULT_COOLDOWNS_MS,
}) {
  const baseUrl = `${useHttps ? 'https' : 'http'}://${formatHost(host)}:${httpPort}`;
  let challenge = null;
  let nonceCount = 0;
  let queue = Promise.resolve();
  let blocked = null; // { until: number, code: IsapiErrorCode }
  let refusals = 0; // logins refused in a row
  let away = null; // { since, last }: when it first and last failed to answer
  const wasAway = () => away !== null && away.last - away.since >= AWAY_MS;

  const authorization = (method, uri) => {
    nonceCount += 1;
    return buildAuthorization({ username, password, method, uri, challenge, nc: nonceCount, cnonce: newCnonce() });
  };

  const challengeFrom = (res) => {
    const offered = headerValues(res.rawHeaders, 'www-authenticate').map(parseChallenge).filter(Boolean);
    const fresh = pickChallenge(offered);
    if (!fresh) throw new IsapiError('AUTH_FAILED', "The recorder asks for a sign-in method this app doesn't support yet.", 401);
    return fresh;
  };

  async function send(method, path, body, contentType = 'application/xml') {
    const baseHeaders = body
      ? { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) }
      : {};
    const attempt = (auth) => request({
      method,
      url: baseUrl + path,
      headers: auth ? { ...baseHeaders, Authorization: auth } : baseHeaders,
      body,
      timeoutMs,
    }).catch(mapRequestError);

    const sentAuth = challenge !== null;
    let res = await attempt(sentAuth ? authorization(method, path) : null);
    if (!sentAuth && wasAway()) {
      away = null;
      blocked = { until: now() + STARTING_MS, code: 'UNREACHABLE', message: STARTING };
      throw Object.assign(new IsapiError('UNREACHABLE', STARTING), { isStarting: true });
    }
    if (res.status === 401) {
      const fresh = challengeFrom(res);
      // Retry only when no credentials were sent yet or the nonce expired (stale flag or a new
      // nonce). Retrying a real rejection would double the failed logins and lock the NVR user.
      const nonceExpired = fresh.stale || fresh.nonce !== challenge?.nonce;
      if (sentAuth && !nonceExpired) return checkStatus(res);
      challenge = fresh;
      nonceCount = 0;
      res = await attempt(authorization(method, path));
    }
    return checkStatus(res);
  }

  const guarded = async (method, path, body, signal, contentType) => {
    if (signal?.aborted) throw new IsapiError('CANCELLED');
    if (blocked && now() < blocked.until) throw new IsapiError(blocked.code, blocked.message);
    try {
      const res = await send(method, path, body, contentType);
      blocked = null;
      away = null;
      refusals = 0;
      return res;
    } catch (err) {
      if (err?.isStarting) throw err;
      const isAway = err instanceof IsapiError && (err.code === 'UNREACHABLE' || err.code === 'TIMEOUT');
      away = isAway ? { since: away?.since ?? now(), last: now() } : null;
      if (isAway) challenge = null; // the next question goes without the login
      const isRefused = err instanceof IsapiError && err.code === 'AUTH_FAILED';
      if (isRefused) refusals += 1;
      const base = err instanceof IsapiError ? cooldowns[err.code] : undefined;
      const pause = base && isRefused ? authPauseMs(refusals, base) : base;
      if (pause) blocked = { until: now() + pause, code: err.code };
      throw err;
    }
  };

  const enqueue = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  return Object.freeze({
    baseUrl,
    /** Away for a while or just started: nothing else should sign in to it either, such as its video. */
    isStarting: () => wasAway() || (blocked?.message === STARTING && now() < blocked.until),
    /** @param {string} path @param {{ signal?: AbortSignal }} [opts] */
    get: (path, { signal } = {}) => enqueue(() => guarded('GET', path, undefined, signal)),
    put: (path, xml, { signal } = {}) => enqueue(() => guarded('PUT', path, xml, signal)),
    /** XML POST, e.g. the recording search. */
    postXml: (path, xml, { signal } = {}) => enqueue(() => guarded('POST', path, xml, signal)),
    /** JSON POST, used by Dahua's /cgi-bin/api calls. */
    postJson: (path, data, { signal } = {}) =>
      enqueue(() => guarded('POST', path, JSON.stringify(data), signal, 'application/json')),
  });
}
