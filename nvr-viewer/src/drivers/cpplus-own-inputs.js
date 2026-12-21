// Single CP Plus / Dahua cameras over the private protocol (direct or Auto Connect). A camera
// has no LogicDeviceManager, so the recorder's camera list call is rejected; its own video
// inputs are then its cameras. This is never tested against a real camera, so every read here
// is defensive: anything that fails leaves "1 camera", never an error.
import { DEVICE_KIND, deviceKindOf, inputCountFrom, looksLikeRecorder } from './device-kind.js';

/** Dahua RPC "method not found" codes (0x10070002 and JSON-RPC's -32601). */
const UNSUPPORTED_CODES = new Set([268894210, -32601]);
const UNSUPPORTED_MESSAGE_RE = /not\s*found|not\s*support|unsupported|no\s*such|not\s*exist|unknown\s*method|invalid\s*method/i;
const INPUT_COUNT_METHODS = Object.freeze(['devVideoInput.getCollect', 'magicBox.getProductDefinition']);

/** Resolves with a call's reply, or null on any failure (rejected, timed out, error reply). */
const tryRpc = async (session, method, params = null) => {
  try {
    const reply = await session.rpc(method, params);
    return reply && !reply.error ? reply : null;
  } catch {
    return null;
  }
};

/**
 * True when an RPC error reply means "this device has no such method".
 * @param {{ code?: number, message?: string }|null|undefined} rpcError @returns {boolean}
 */
export function isUnsupportedRpc(rpcError) {
  if (!rpcError || typeof rpcError !== 'object') return false;
  return UNSUPPORTED_CODES.has(Number(rpcError.code)) || UNSUPPORTED_MESSAGE_RE.test(String(rpcError.message ?? ''));
}

/**
 * Decides, after the recorder's camera list call was rejected with `rpcError`, whether the
 * device is a single camera. A model that names a recorder always keeps the recorder path.
 * @param {object} session @param {{ code?: number, message?: string }|null|undefined} rpcError
 * @returns {Promise<boolean>}
 */
export async function isOwnInputsDevice(session, rpcError) {
  if (!rpcError) return false; // a timeout or dropped session is not "unsupported"
  const reply = await tryRpc(session, 'magicBox.getDeviceType');
  const model = typeof reply?.params?.type === 'string' ? reply.params.type : '';
  if (looksLikeRecorder({ model })) return false;
  return isUnsupportedRpc(rpcError) || deviceKindOf({ model }) === DEVICE_KIND.CAMERA;
}

/** The camera's own video input count; 1 when the device does not say. */
async function inputCount(session) {
  for (const method of INPUT_COUNT_METHODS) {
    const reply = await tryRpc(session, method);
    const count = inputCountFrom(reply?.params) ?? (typeof reply?.result === 'number' ? inputCountFrom(reply.result) : null);
    if (count) return count;
  }
  return 1;
}

/** Channel titles by 0-based input; the table may be a list or (on cameras) a single entry. */
async function inputTitles(session) {
  const reply = await tryRpc(session, 'configManager.getConfig', { name: 'ChannelTitle' });
  const table = reply?.params?.table;
  const rows = Array.isArray(table) ? table : table && typeof table === 'object' ? [table] : [];
  return rows.map((row) => (row && typeof row.Name === 'string' ? row.Name : ''));
}

async function machineName(session) {
  const reply = await tryRpc(session, 'magicBox.getMachineName');
  return typeof reply?.params?.name === 'string' ? reply.params.name : '';
}

/**
 * The camera's own video inputs as cameras, in the same shape as the recorder list.
 * Never rejects: anything unreadable gives one camera named after the device.
 * @param {object} session
 * @returns {Promise<import('../isapi/parsers.js').Camera[]>}
 */
export async function listOwnInputs(session) {
  const count = await inputCount(session);
  const titles = await inputTitles(session);
  const fallbackName = count === 1 ? await machineName(session) : '';
  return Array.from({ length: count }, (_, i) => {
    const cameraNo = i + 1;
    return Object.freeze({
      cameraNo,
      name: titles[i] || fallbackName || `Camera ${cameraNo}`,
      ipAddress: '',
      protocol: '',
      port: null,
      online: true, // the camera itself answered
      main: Object.freeze({ id: String(cameraNo * 100 + 1) }),
      sub: Object.freeze({ id: String(cameraNo * 100 + 2) }),
    });
  });
}
