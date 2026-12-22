// Hikvision side of a settings change, over ISAPI (directly or through the ISUP gateway): GET
// the page's document, change one leaf with xml-edit (everything else kept as the recorder sent
// it), PUT the whole document back. Same interface as cpplus-adapter.js.
import { IsapiError } from '../isapi/client.js';
import { parseXml, text } from '../isapi/parsers.js';
import { setLeaf } from '../isapi/xml-edit.js';
import { putXml } from '../drivers/hikvision-cameras.js';

/** @typedef {import('./fields.js').Field} Field */

const bodyText = (res) => (Buffer.isBuffer(res?.body) ? res.body.toString('utf8') : String(res?.body ?? ''));

/** The leaf's text under the root element, or undefined when a step is missing. */
function leafText(xml, leaf) {
  let node;
  try {
    const parsed = parseXml(xml);
    node = parsed[Object.keys(parsed).find((k) => k !== '?xml')];
  } catch {
    return undefined;
  }
  for (const step of leaf) {
    if (node === null || typeof node !== 'object' || !(step in node)) return undefined;
    node = Array.isArray(node[step]) ? node[step][0] : node[step];
  }
  return typeof node === 'object' ? undefined : text(node).trim();
}

/** The leaf as the field's kind: booleans and numbers from their text. */
export function hikValue(field, raw) {
  if (raw === undefined) return undefined;
  if (field.kind === 'bool') return raw === 'true' ? true : raw === 'false' ? false : undefined;
  if (field.kind === 'int') return Number.isFinite(Number(raw)) && raw !== '' ? Number(raw) : undefined;
  return raw;
}

/** Turns "the recorder said no" into REJECTED, leaving link errors as they are. */
async function put(client, path, xml) {
  try {
    await putXml(client, path, xml);
  } catch (err) {
    if (err?.code === 'BAD_RESPONSE' || err?.code === 'FORBIDDEN' || err?.code === 'NOT_FOUND') {
      throw new IsapiError('REJECTED', err.message || 'The recorder refused the change.');
    }
    throw err;
  }
}

/** Canonical form for comparing two documents (whitespace and attribute order ignored). */
const canonical = (xml) => {
  try { return JSON.stringify(parseXml(xml)); } catch { return String(xml); }
};

/**
 * @param {{ get: Function, put: Function }} client
 */
export function hikvisionAdapter(client) {
  return Object.freeze({
    brand: 'hikvision',
    /** @param {Field} field @param {number} cameraNo */
    async read(field, cameraNo = 0) {
      return bodyText(await client.get(field.hikvision.path(cameraNo)));
    },
    valueOf: (field, cameraNo, xml) => hikValue(field, leafText(xml, field.hikvision.leaf)),
    withValue(field, cameraNo, xml, value) {
      if (leafText(xml, field.hikvision.leaf) === undefined) throw new IsapiError('NOT_FOUND', 'This recorder does not have that setting.');
      return setLeaf(xml, field.hikvision.leaf, String(value));
    },
    async write(field, cameraNo, xml) {
      await put(client, field.hikvision.path(cameraNo), xml);
      return null;
    },
    same: (a, b) => canonical(a) === canonical(b),
  });
}

/** Documents kept by a whole-settings backup. */
export const RECORDER_DOCS = Object.freeze([
  { key: 'deviceInfo', path: () => '/ISAPI/System/deviceInfo' },
  { key: 'network', path: () => '/ISAPI/System/Network/interfaces/1', network: true },
]);
export const CAMERA_DOCS = Object.freeze([
  { key: 'motionDetection', path: (n) => `/ISAPI/System/Video/inputs/channels/${n}/motionDetection` },
  { key: 'image', path: (n) => `/ISAPI/Image/channels/${n}` },
  { key: 'overlays', path: (n) => `/ISAPI/System/Video/inputs/channels/${n}/overlays` },
]);

/**
 * @param {{ get: Function, put: Function }} client @param {number[]} cameraNos
 */
export function hikvisionBackupItems(client, cameraNos) {
  const item = (key, path, network) => ({
    key, network: Boolean(network),
    read: async () => bodyText(await client.get(path)),
    write: (xml) => put(client, path, xml),
  });
  const items = [
    ...RECORDER_DOCS.map((d) => item(d.key, d.path(), d.network)),
    ...cameraNos.flatMap((n) => CAMERA_DOCS.map((d) => item(`${d.key}:${n}`, d.path(n)))),
  ];
  return { items, same: (a, b) => canonical(a) === canonical(b) };
}
