// Client for the ISUP gateway, a separate service that Hikvision recorders dial out to
// (ISUP 5.0) from any network. It tunnels ISAPI requests to a connected device and
// serves its live video and snapshots, so the regular Hikvision driver works unchanged.
import { httpRequest, RequestError } from '../http/request.js';
import { IsapiError } from '../isapi/client.js';

/** The gateway waits up to ~12 s for a camera's first keyframe; leave room for that. */
const MIN_TIMEOUT_MS = 15_000;
const DEVICE_LIST_CACHE_MS = 3_000;
const DEVICE_LIST_TIMEOUT_MS = 3_000;
/** How long the gateway's playback ability (from /health) is trusted before asking again. */
const HEALTH_CACHE_MS = 30_000;

const notConnected = () => new IsapiError('UNREACHABLE',
  "This recorder hasn't connected to this app yet. Once it is set up to connect here it does so on its own — try again in a minute.");
const gatewayDown = () => new IsapiError('UNREACHABLE',
  "The service that recorders at other sites connect to isn't answering. Ask your installer to check it.");

/**
 * Turns a gateway answer into the same errors a direct ISAPI connection gives.
 * A gateway 401 means this app's token is wrong, never the recorder password.
 * @param {{ status: number }} res
 */
function checkStatus(res) {
  const { status } = res;
  if (status >= 200 && status < 300) return res;
  if (status === 503) throw notConnected();
  if (status === 429) throw new IsapiError('HTTP_ERROR', 'The recorder is busy. Try again in a moment.', 429);
  if (status === 502) throw new IsapiError('TIMEOUT', 'The recorder did not answer in time. Try again in a moment.');
  if (status === 504) throw new IsapiError('BAD_RESPONSE', "The camera hasn't sent a picture yet. Try again in a moment.");
  if (status === 404) throw new IsapiError('NOT_FOUND', undefined, 404);
  if (status === 403) throw new IsapiError('FORBIDDEN', undefined, 403);
  if (status === 401) throw new IsapiError('HTTP_ERROR', 'The remote-site connection service refused this app. Ask your installer to check its token.', 401);
  throw new IsapiError('HTTP_ERROR', `The recorder returned an unexpected error (code ${status}). Try again in a moment.`, status);
}

const mapRequestError = (err) => {
  if (!(err instanceof RequestError)) throw err;
  if (err.code === 'TIMEOUT') throw new IsapiError('TIMEOUT');
  throw gatewayDown();
};

/**
 * @param {{ url?: string, token?: string, request?: typeof httpRequest, now?: () => number,
 *   soundRelayUrl?: string }} options
 *   soundRelayUrl: the sound relay (sound-relay.js); without it ISUP video plays without sound.
 */
export function createIsupGateway({ url = '', token = '', request = httpRequest, now = Date.now, soundRelayUrl = '' } = {}) {
  const base = url.replace(/\/+$/, '');
  const relay = soundRelayUrl.replace(/\/+$/, '');
  const enabled = Boolean(base && token);
  const authHeaders = Object.freeze({ Authorization: `Bearer ${token}` });
  let cached = { at: -Infinity, ids: new Set() };

  /**
   * Ids of devices connected right now. Throws when the gateway is down or refuses this
   * app, so the user sees that instead of "not connected yet".
   * @returns {Promise<Set<string>>}
   */
  async function connectedIds() {
    if (now() - cached.at < DEVICE_LIST_CACHE_MS) return cached.ids;
    const res = await request({ url: `${base}/devices`, headers: authHeaders, timeoutMs: DEVICE_LIST_TIMEOUT_MS })
      .catch(mapRequestError);
    checkStatus(res);
    let list;
    try {
      list = JSON.parse(String(res.body));
    } catch {
      throw new IsapiError('BAD_RESPONSE');
    }
    const ids = new Set(Array.isArray(list) ? list.map((d) => String(d?.deviceId ?? '')) : []);
    cached = { at: now(), ids };
    return ids;
  }

  /**
   * An ISAPI client (same shape as createIsapiClient) for one connected device.
   * @param {string} deviceId @param {{ timeoutMs?: number }} [opts]
   */
  function clientFor(deviceId, { timeoutMs = MIN_TIMEOUT_MS } = {}) {
    const prefix = `${base}/isapi/${encodeURIComponent(deviceId)}`;
    const wait = Math.max(timeoutMs, MIN_TIMEOUT_MS);
    const send = async (method, path, body, contentType, signal) => {
      if (signal?.aborted) throw new IsapiError('CANCELLED');
      const headers = body
        ? { ...authHeaders, 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) }
        : authHeaders;
      const res = await request({ method, url: prefix + path, headers, body, timeoutMs: wait }).catch(mapRequestError);
      return checkStatus(res);
    };
    return Object.freeze({
      baseUrl: `isup://${deviceId}`,
      get: (path, { signal } = {}) => send('GET', path, undefined, undefined, signal),
      put: (path, xml, { signal } = {}) => send('PUT', path, xml, 'application/xml', signal),
      postXml: (path, xml, { signal } = {}) => send('POST', path, xml, 'application/xml', signal),
      postJson: (path, data, { signal } = {}) => send('POST', path, JSON.stringify(data), 'application/json', signal),
    });
  }

  /**
   * Hands the gateway every ISUP recorder's own key, replacing the list it had. The gateway
   * keeps them in memory only, so this is repeated (see key-sync.js). Throws on failure.
   * @param {{ deviceId: string, key: string }[]} keys
   */
  async function setKeys(keys) {
    const body = keys.map(({ deviceId, key }) => `${deviceId}\t${key}\n`).join('');
    const headers = { ...authHeaders, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) };
    const res = await request({ method: 'PUT', url: `${base}/devices/keys`, headers, body, timeoutMs: DEVICE_LIST_TIMEOUT_MS })
      .catch(mapRequestError);
    checkStatus(res);
  }

  const NONE = Object.freeze({ playback: false, events: false, talk: false });
  let health = { at: -Infinity, features: NONE };
  /**
   * What this gateway offers from its /health: recordings (`playback`), live events
   * (`events`) and two-way talk (`talk`). Never throws: a gateway that is down offers nothing.
   * @returns {Promise<{ playback: boolean, events: boolean, talk: boolean }>}
   */
  async function features() {
    if (!enabled) return NONE;
    if (now() - health.at < HEALTH_CACHE_MS) return health.features;
    let found = NONE;
    try {
      const res = await request({ url: `${base}/health`, timeoutMs: DEVICE_LIST_TIMEOUT_MS });
      const body = res.status === 200 ? JSON.parse(String(res.body)) : {};
      found = Object.freeze({ playback: body?.playback === true, events: body?.events === true, talk: body?.talk === true });
    } catch {
      found = NONE;
    }
    health = { at: now(), features: found };
    return found;
  }
  /** Whether this gateway can play recordings back (older gateways cannot). */
  const playbackReady = async () => (await features()).playback;

  /**
   * A recorder's talk channels (the gateway's read-only GET /ISAPI/System/TwoWayAudio/channels).
   * @param {string} deviceId @returns {Promise<{ id: number, enabled: boolean, codec: string, g711: boolean }[]>}
   */
  async function talkChannels(deviceId) {
    const res = await request({ url: `${base}/talk/${encodeURIComponent(deviceId)}/channels`, headers: authHeaders, timeoutMs: MIN_TIMEOUT_MS })
      .catch(mapRequestError);
    checkStatus(res);
    let list;
    try { list = JSON.parse(String(res.body))?.channels; } catch { throw new IsapiError('BAD_RESPONSE'); }
    return (Array.isArray(list) ? list : []).filter((c) => Number.isInteger(c?.id))
      .map((c) => Object.freeze({ id: c.id, enabled: c.enabled === true, codec: String(c.codec ?? ''), g711: c.g711 === true }));
  }

  return Object.freeze({
    enabled,
    playbackReady,
    features,
    talkChannels,
    /** Base URL and token for the server-side event feed (never sent to a browser). */
    eventsAccess: () => (enabled ? Object.freeze({ url: `${base}/events/stream`, token }) : null),
    /**
     * go2rtc source for a recording played back from `start` to `end` ("YYYYMMDDTHHMMSS",
     * recorder clock). ffmpeg reads it at the video's own pace (ISUP_PLAYBACK_INPUT), because
     * the recorder may send faster than real time and the player would then fast-forward.
     * @param {string} deviceId @param {number} channel @param {string} start @param {string} end
     */
    playbackSource: (deviceId, channel, start, end) => {
      const query = new URLSearchParams({ start, end, token }).toString();
      return `ffmpeg:${base}/playback/${encodeURIComponent(deviceId)}/${Number(channel)}?${query}#input=isuppb#video=copy`;
    },
    /** The same recording as plain MPEG-PS, as fast as the recorder sends it (src/kept). Holds the token: never logged. */
    playbackUrl: (deviceId, channel, start, end) => (
      `${base}/playback/${encodeURIComponent(deviceId)}/${Number(channel)}?${new URLSearchParams({ start, end, token })}`),
    /** Whether live video can carry a camera's sound (the sound relay is running). */
    soundReady: Boolean(relay),
    setKeys,
    /** @param {string} deviceId @returns {Promise<boolean>} */
    isConnected: async (deviceId) => enabled && (await connectedIds()).has(deviceId),
    clientFor,
    /**
     * go2rtc source for one stream: ffmpeg only repackages the gateway's MPEG-PS (the
     * camera's own H.265, no transcoding; see ISUP_INPUT). Browsers that cannot play H.265
     * get the H.264 fallback that prepareStream adds.
     * A camera with sound is read through the sound relay (see sound-relay.js) and gets its
     * sound as AAC (it sends G.711, which browsers do not play in this player); the conversion
     * is cheap. Without sound, or without the relay, no audio is asked for: asking for it on the
     * plain gateway stream stops the video from starting.
     * @param {string} deviceId @param {string} streamId @param {{ audio?: boolean }} [opts]
     */
    liveSource: (deviceId, streamId, { audio = false } = {}) => {
      const path = `/live/${encodeURIComponent(deviceId)}/${encodeURIComponent(streamId)}`;
      return audio && relay
        ? `ffmpeg:${relay}${path}#input=isup#video=copy#audio=aac`
        : `ffmpeg:${base}${path}?token=${encodeURIComponent(token)}#input=isup#video=copy`;
    },
  });
}
