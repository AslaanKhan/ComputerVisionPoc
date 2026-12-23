// What recorders and cameras answer to a search of the network: Hikvision's own search and ONVIF's
// (WS-Discovery). Both are plain documents; nothing in them is trusted beyond showing it.
import { randomUUID } from 'node:crypto';
import { parseXml, text } from '../isapi/parsers.js';

const MAX_TEXT = 80;
const XML_LIMIT = 16 * 1024;
const RECORDER_MODEL = /(?:NVR|DVR|XVR|HVR|HGHI|HQHI|HUHI|^(?:i?DS-)?(?:7|8|9)\d)/i;

export const hikvisionQuestion = () => Buffer.from(`<?xml version="1.0" encoding="utf-8"?><Probe><Uuid>${randomUUID().toUpperCase()}</Uuid><Types>inquiry</Types></Probe>`);
export const onvifQuestion = () => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl"><e:Header><w:MessageID>uuid:${randomUUID()}</w:MessageID><w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To><w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header><e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`);

const short = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, MAX_TEXT);
const portOf = (value) => { const n = Number(value); return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null; };

/** Recorder or camera, as far as the model says; null when it does not. @param {string} model */
export const kindOfModel = (model) => (RECORDER_MODEL.test(model) ? 'recorder' : /^(?:DS-2|IPC)|camera|dome|bullet/i.test(model) ? 'camera' : null);

/** @param {Buffer} message @returns {{ brand: 'hikvision', model: string, kind: string|null, httpPort: number|null, needsSetup: boolean }|null} */
export function readHikvisionAnswer(message) {
  if (message.length > XML_LIMIT) return null;
  try {
    const doc = parseXml(message.toString('utf8')).ProbeMatch;
    if (!doc || typeof doc !== 'object') return null;
    const model = short(text(doc.DeviceDescription));
    // A new device without a password yet: it must be set up on its own page first.
    return { brand: 'hikvision', model, kind: kindOfModel(model), httpPort: portOf(text(doc.HttpPort)), needsSetup: /^false$/i.test(short(text(doc.Activated))) };
  } catch { return null; }
}

const scope = (all, name) => {
  const found = new RegExp(`onvif://www\\.onvif\\.org/${name}/([^\\s<]+)`, 'i').exec(all)?.[1] ?? '';
  try { return short(decodeURIComponent(found)); } catch { return short(found); }
};
const brandOfName = (name) => (/hikvision|prama|hilook/i.test(name) ? 'hikvision' : /cp[\s-]?plus/i.test(name) ? 'cpplus' : /dahua/i.test(name) ? 'dahua' : null);

/** @param {Buffer} message @returns {{ brand: string|null, model: string, kind: string|null, httpPort: number|null }|null} */
export function readOnvifAnswer(message) {
  if (message.length > XML_LIMIT) return null;
  const all = message.toString('utf8');
  if (!/ProbeMatches/.test(all) || !/onvif/i.test(all)) return null;
  const model = scope(all, 'hardware');
  const name = scope(all, 'name');
  const url = /https?:\/\/\d[^\s<]*/.exec(all)?.[0];
  let httpPort = null;
  try { const u = new URL(url); if (u.protocol === 'http:') httpPort = portOf(u.port || 80); } catch { /* no usable address in it */ }
  return { brand: brandOfName(`${name} ${model}`), model: model || name, kind: kindOfModel(model), httpPort };
}
