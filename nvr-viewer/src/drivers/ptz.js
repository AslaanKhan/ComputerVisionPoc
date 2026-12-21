// Moving and zooming cameras (PTZ) for each kind of recorder. Each driver answers two questions:
// what a camera can do (capabilities) and "move this way now" (a continuous move; all zeros stops).
// A camera without a motor, or a recorder that refuses the question, simply "cannot move".
import { IsapiError } from '../isapi/client.js';
import { parseXml } from '../isapi/parsers.js';
import { parseKeyValues } from './dahua-parsers.js';
import { CPPLUS_OBSERVED, NOT_OBSERVED_CODE, NOT_OBSERVED_REASON } from './observed-commands.js';

/**
 * @typedef {{ move: boolean, zoom: boolean }} PtzCaps
 * @typedef {{ pan: number, tilt: number, zoom: number }} PtzVector  each -1..1; 0 everywhere stops
 * Every driver's move(client, cameraNo, vector, previous) gets the move it is replacing (null when
 * none is known), so a stop names the right move even after the connection was replaced.
 */

export const NO_PTZ = Object.freeze({ move: false, zoom: false });
const MAX_CHANNEL = 256;

/**
 * Errors that mean "not this camera / not supported". A busy, unreachable or confused recorder
 * (429, 5xx, a bad answer) is not a refusal: it is asked again later instead of being remembered.
 */
const REFUSAL_STATUSES = new Set([400, 403, 404, 405, 501]);
const isRefusal = (err) => err instanceof IsapiError
  && (REFUSAL_STATUSES.has(err.status) || (err.status === undefined && ['NOT_FOUND', 'FORBIDDEN'].includes(err.code)));

const checkChannel = (cameraNo) => {
  if (!Number.isInteger(cameraNo) || cameraNo < 1 || cameraNo > MAX_CHANNEL) throw new IsapiError('NOT_FOUND', 'That camera does not exist.');
};

const truthy = (v) => String(v ?? '').trim().toLowerCase() === 'true';
const clampUnit = (n) => Math.max(-1, Math.min(1, Number(n) || 0));

/**
 * Hikvision capabilities. An NVR answers for its IP cameras on PTZCtrlProxy (with `enabled`);
 * a camera answers on PTZCtrl (with the spaces it can move in).
 * @param {string|Buffer} xml @returns {PtzCaps}
 */
export function parseHikPtzCaps(xml) {
  const doc = parseXml(xml);
  const cap = doc.PTZChannelCap ?? doc.PTZChanelCap ?? null;
  if (!cap || typeof cap !== 'object') return NO_PTZ;
  if ('enabled' in cap && !truthy(typeof cap.enabled === 'object' ? cap.enabled['#text'] : cap.enabled)) return NO_PTZ;
  const hasPanTilt = 'ContinuousPanTiltSpace' in cap || 'AbsolutePanTiltPositionSpace' in cap;
  const hasZoom = 'ContinuousZoomSpace' in cap || 'AbsoluteZoomPositionSpace' in cap;
  // The NVR's proxy answer only says "enabled": the camera behind it is a PTZ camera; assume it zooms too.
  if (!hasPanTilt && !hasZoom) return Object.freeze({ move: true, zoom: true });
  return Object.freeze({ move: hasPanTilt, zoom: hasZoom });
}

const HIK_BASES = Object.freeze([
  (n) => `/ISAPI/ContentMgmt/PTZCtrlProxy/channels/${n}`, // recorder: its IP camera on channel n
  (n) => `/ISAPI/PTZCtrl/channels/${n}`, // a camera itself
]);

/** Remembers which of the two Hikvision paths worked for a client, so moves go straight there. */
const hikPathOf = new WeakMap();

export const hikvisionPtz = Object.freeze({
  /** @param {object} client @param {number} cameraNo @returns {Promise<PtzCaps>} */
  async capabilities(client, cameraNo) {
    checkChannel(cameraNo);
    for (const base of HIK_BASES) {
      try {
        const res = await client.get(`${base(cameraNo)}/capabilities`);
        const caps = parseHikPtzCaps(res.body);
        if (caps.move || caps.zoom) {
          const known = hikPathOf.get(client) ?? new Map();
          hikPathOf.set(client, new Map(known).set(cameraNo, base));
        }
        return caps;
      } catch (err) {
        if (!isRefusal(err)) throw err;
      }
    }
    return NO_PTZ;
  },

  /**
   * Starts or stops a move. Uses the path that answered the capability question; when that is not
   * known (a new connection) and the first path is refused, the other one is tried and remembered.
   * @param {object} client @param {number} cameraNo @param {PtzVector} v
   */
  async move(client, cameraNo, v) {
    checkChannel(cameraNo);
    const scale = (n) => Math.round(clampUnit(n) * 60); // 60 of 100: fast enough, still easy to aim
    const xml = `<?xml version="1.0" encoding="UTF-8"?><PTZData><pan>${scale(v.pan)}</pan><tilt>${scale(v.tilt)}</tilt><zoom>${scale(v.zoom)}</zoom></PTZData>`;
    const known = hikPathOf.get(client)?.get(cameraNo);
    const bases = known ? [known] : HIK_BASES;
    for (const [i, base] of bases.entries()) {
      try {
        await client.put(`${base(cameraNo)}/continuous`, xml);
        if (!known) hikPathOf.set(client, new Map(hikPathOf.get(client) ?? []).set(cameraNo, base));
        return;
      } catch (err) {
        if (i === bases.length - 1 || !isRefusal(err)) throw err;
      }
    }
  },
});

/** Dahua/CP Plus "code" for a direction, as ptz.cgi and the ptz.start RPC name it. */
export function dahuaCode({ pan, tilt, zoom }) {
  const p = Math.sign(clampUnit(pan));
  const t = Math.sign(clampUnit(tilt));
  const z = Math.sign(clampUnit(zoom));
  if (z) return z > 0 ? 'ZoomTele' : 'ZoomWide';
  const vertical = t > 0 ? 'Up' : 'Down';
  const horizontal = p > 0 ? 'Right' : 'Left';
  if (p && t) return `${horizontal}${vertical}`;
  if (t) return vertical;
  if (p) return horizontal;
  return null;
}

/** Dahua capability answer ("caps.Pan=true" lines, or the RPC's caps object). */
export function dahuaCapsFrom(caps) {
  const pan = truthy(caps.Pan) || truthy(caps.Tile) || truthy(caps.Tilt);
  const zoom = truthy(caps.Zoom);
  return Object.freeze({ move: pan, zoom });
}

const DAHUA_SPEED = 4; // 1-8

/** Dahua recorders and cameras over CGI (HTTP digest). Channels are 1-based here. */
export const dahuaPtz = Object.freeze({
  async capabilities(client, cameraNo) {
    checkChannel(cameraNo);
    try {
      const res = await client.get(`/cgi-bin/ptz.cgi?action=getCurrentProtocolCaps&channel=${cameraNo}`);
      const kv = parseKeyValues(res.body);
      const caps = Object.fromEntries([...kv].map(([k, v]) => [k.replace(/^caps\./, ''), v]));
      return dahuaCapsFrom(caps);
    } catch (err) {
      if (isRefusal(err)) return NO_PTZ;
      throw err;
    }
  },

  async move(client, cameraNo, v, previous = null) {
    checkChannel(cameraNo);
    const code = dahuaCode(v);
    if (!code) {
      const last = stopCodeFor(client, cameraNo, previous);
      await client.get(`/cgi-bin/ptz.cgi?action=stop&channel=${cameraNo}&code=${last}&arg1=0&arg2=0&arg3=0`);
      return;
    }
    rememberCode(client, cameraNo, code);
    await client.get(`/cgi-bin/ptz.cgi?action=start&channel=${cameraNo}&code=${code}&arg1=${DAHUA_SPEED}&arg2=${DAHUA_SPEED}&arg3=0`);
  },
});

/** Dahua stops a move by naming it again, so the last move of each camera is kept. */
const lastDahuaCode = new WeakMap();
const rememberCode = (client, cameraNo, code) => {
  const known = lastDahuaCode.get(client) ?? new Map();
  lastDahuaCode.set(client, new Map(known).set(cameraNo, code));
};
/**
 * The move a stop must name: the one being replaced, else the last one sent on this connection.
 * When neither is known a stop is still sent (Dahua firmware stops any move on a stop command).
 */
const stopCodeFor = (client, cameraNo, previous) => (previous && dahuaCode(previous))
  || lastDahuaCode.get(client)?.get(cameraNo) || 'Up';

/**
 * CP Plus over its private protocol (JSON-RPC). The RPC counts channels from 0. These commands
 * were never observed from a real client, so the app uses `cpplusPtz` (switched off) instead.
 */
export const cpplusRpcPtz = Object.freeze({
  async capabilities(session, cameraNo) {
    checkChannel(cameraNo);
    try {
      const reply = await session.rpc('ptz.getCurrentProtocolCaps', { channel: cameraNo - 1 });
      if (reply?.error || reply?.result === false) return NO_PTZ;
      return dahuaCapsFrom(reply?.params?.caps ?? reply?.params ?? {});
    } catch (err) {
      if (isRefusal(err)) return NO_PTZ;
      throw err;
    }
  },

  async move(session, cameraNo, v, previous = null) {
    checkChannel(cameraNo);
    const code = dahuaCode(v);
    const call = async (method, c, speed) => {
      const reply = await session.rpc(method, { channel: cameraNo - 1, code: c, arg1: speed, arg2: speed, arg3: 0 });
      if (reply?.error || reply?.result === false) throw new IsapiError('HTTP_ERROR', 'The recorder refused to move this camera.');
    };
    if (!code) {
      await call('ptz.stop', stopCodeFor(session, cameraNo, previous), 0);
      return;
    }
    rememberCode(session, cameraNo, code);
    await call('ptz.start', code, DAHUA_SPEED);
  },
});

/**
 * CP Plus PTZ as the app uses it: the RPC driver only once its commands were observed
 * (CPPLUS_OBSERVED.ptz); until then every camera "cannot move" and nothing is sent.
 * @param {Readonly<Record<string, boolean>>} [observed]
 */
export function gatedCpplusPtz(observed = CPPLUS_OBSERVED) {
  if (observed.ptz === true) return cpplusRpcPtz;
  return Object.freeze({
    async capabilities(session, cameraNo) {
      checkChannel(cameraNo);
      return NO_PTZ;
    },
    async move(session, cameraNo) {
      checkChannel(cameraNo);
      throw new IsapiError(NOT_OBSERVED_CODE, NOT_OBSERVED_REASON);
    },
  });
}

export const cpplusPtz = gatedCpplusPtz();

/** PTZ support by driver id. */
/** CP Plus model names on their web interface: "CP-UNR-…", "CP-VNC-…", "CP PLUS …". */
const CPPLUS_BRAND_RE = /^\s*CP[-\s]|CP\s?PLUS/i;
/** client -> whether the device behind it is CP Plus branded (asked once per connection) */
const cpplusBrand = new WeakMap();

async function isCpplusBranded(client) {
  if (cpplusBrand.has(client)) return cpplusBrand.get(client);
  try {
    const res = await client.get('/cgi-bin/magicBox.cgi?action=getDeviceType');
    const branded = CPPLUS_BRAND_RE.test(parseKeyValues(res.body).get('type') ?? '');
    cpplusBrand.set(client, branded);
    return branded;
  } catch (err) {
    if (!isRefusal(err)) throw err;
    cpplusBrand.set(client, false); // no brand answer: a Dahua, as before
    return false;
  }
}

/**
 * Dahua CGI PTZ, except for a CP Plus reached over its web interface: its moves were never
 * observed either, so it gets the same switch as over the private protocol (CPPLUS_OBSERVED.ptz).
 * @param {Readonly<Record<string, boolean>>} [observed]
 */
export function brandGatedDahuaPtz(observed = CPPLUS_OBSERVED) {
  if (observed.ptz === true) return dahuaPtz;
  const off = gatedCpplusPtz(observed);
  const pick = async (client) => ((await isCpplusBranded(client)) ? off : dahuaPtz);
  return Object.freeze({
    capabilities: async (client, cameraNo) => (await pick(client)).capabilities(client, cameraNo),
    move: async (client, cameraNo, v, previous = null) => (await pick(client)).move(client, cameraNo, v, previous),
  });
}

export const PTZ_DRIVERS = Object.freeze({ hikvision: hikvisionPtz, dahua: brandGatedDahuaPtz(), cpplus: cpplusPtz });
