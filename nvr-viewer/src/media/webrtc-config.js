/**
 * Low-delay live video over go2rtc's WebRTC, off unless NVR_APP_WEBRTC=1.
 *
 * Signalling (the offer and answer) goes over the same /media WebSocket as MSE, so it stays behind
 * this app's login; only the media itself (DTLS-SRTP, keyed by that signalling) uses the WebRTC
 * port. go2rtc's HTTP API stays private.
 *
 *   NVR_APP_WEBRTC=1                       turn it on
 *   NVR_APP_WEBRTC_LISTEN=":8555"          where go2rtc listens, UDP and TCP (":port" = all addresses)
 *   NVR_APP_WEBRTC_CANDIDATES="ip:port,…"  the address browsers are told to connect to: the public
 *                                          IP and published port when go2rtc is behind NAT or Docker
 *
 * No outside STUN server is used (ice_servers: []), so the public address must be given here.
 */

export const DEFAULT_WEBRTC_LISTEN = ':8555';
const MAX_CANDIDATES = 4;
const LISTEN_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])?:(?<port>\d{1,5})$/i;
const CANDIDATE_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]|[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?):(?<port>\d{1,5})$/i;

/** @typedef {{ enabled: boolean, listen: string, candidates: readonly string[] }} WebrtcSettings */

const validPort = (port) => Number(port) >= 1 && Number(port) <= 65535;

/** "host:port" with a port from 1 to 65535, or null. @param {string} text @param {RegExp} re */
const checked = (text, re) => {
  const port = re.exec(text)?.groups?.port;
  return port && validPort(port) ? text : null;
};

/** go2rtc reads "stun:<port>" as "ask a STUN server for my address": not allowed here. */
const isStunWord = (candidate) => /^stun:/i.test(candidate);

/**
 * Reads the WebRTC settings from the environment. A listen address that is not ":port" or
 * "ip:port" gives the default; candidates that are not "host:port" are left out.
 * @param {Record<string, string|undefined>} env @returns {Readonly<WebrtcSettings>}
 */
export function readWebrtcSettings(env) {
  const listen = checked(String(env.NVR_APP_WEBRTC_LISTEN ?? '').trim(), LISTEN_RE) ?? DEFAULT_WEBRTC_LISTEN;
  const candidates = String(env.NVR_APP_WEBRTC_CANDIDATES ?? '')
    .split(',').map((c) => c.trim()).filter((c) => !isStunWord(c) && checked(c, CANDIDATE_RE));
  return Object.freeze({
    enabled: String(env.NVR_APP_WEBRTC ?? '').trim() === '1',
    listen,
    candidates: Object.freeze([...new Set(candidates)].slice(0, MAX_CANDIDATES)),
  });
}

/**
 * The go2rtc config lines for WebRTC: off (no fixed port) unless enabled. Values were validated
 * by readWebrtcSettings, so they are safe inside YAML quotes.
 * @param {WebrtcSettings|null|undefined} settings @returns {string[]}
 */
export function webrtcYaml(settings) {
  if (!settings?.enabled) return ['webrtc:', '  listen: ""'];
  const candidates = settings.candidates.length
    ? ['  candidates:', ...settings.candidates.map((c) => `    - "${c}"`)]
    : [];
  return ['webrtc:', `  listen: "${settings.listen}"`, ...candidates, '  ice_servers: []'];
}
