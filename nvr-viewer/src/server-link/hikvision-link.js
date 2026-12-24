// A Hikvision recorder's own connection to a platform (ISUP, on its pages "Platform Access"), read and
// changed over ISAPI. Only the parts this app knows are changed; everything else goes back as the
// recorder sent it. A model whose document has other names is not touched: the person is shown the steps.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { IsapiError } from '../isapi/client.js';
import { parseXml, text } from '../isapi/parsers.js';
import { removeLeaf, setLeaf } from '../isapi/xml-edit.js';
import { putXml } from '../drivers/hikvision-cameras.js';

export const ISUP_PATH = '/ISAPI/System/Network/Ehome';
const RESTART_PATH = '/ISAPI/System/reboot';
export const HIK_CONNECT_PATH = '/ISAPI/System/Network/EZVIZ';
const VERSION_5 = 'v5.0';
const NO_RIGHT = /privilege|permission|right/i;
const NOT_KNOWN = "This recorder's ISUP settings can't be changed from here. Set them on the recorder's own page instead.";

const bodyText = (res) => (Buffer.isBuffer(res?.body) ? res.body.toString('utf8') : String(res?.body ?? ''));
function rootOf(xml) {
  try {
    const parsed = parseXml(xml);
    const root = parsed[Object.keys(parsed).find((k) => k !== '?xml')];
    return root && typeof root === 'object' ? root : {};
  } catch { return {}; }
}
/** A leaf's text, or undefined when the document has no such element. */
const leaf = (root, name) => {
  if (!(name in root)) return undefined;
  const value = root[name];
  return (value !== null && typeof value === 'object' ? text(value['#text'] ?? '') : text(value)).trim();
};
const yesNo = (value) => (value === 'true' ? true : value === 'false' ? false : null);

/** What the ISUP document says, as shown to a person. The key is never in it: recorders do not send it. */
function linkOf(xml) {
  const root = rootOf(xml);
  const byName = leaf(root, 'addressingFormatType') === 'hostname';
  return Object.freeze({
    enabled: yesNo(leaf(root, 'enabled')) ?? false,
    address: (byName ? leaf(root, 'hostName') : leaf(root, 'ipAddress')) ?? '',
    port: Number(leaf(root, 'portNo')) || null,
    deviceId: leaf(root, 'deviceID') ?? '',
    connected: yesNo(leaf(root, 'registerStatus')),
  });
}

/** Whether Hik-Connect is on and connected; null when this model does not say. */
async function readHikConnect(client) {
  const res = await client.get(HIK_CONNECT_PATH).catch(() => null);
  if (!res) return null;
  const root = rootOf(bodyText(res));
  const enabled = yesNo(leaf(root, 'enabled'));
  return enabled === null ? null : Object.freeze({ enabled, connected: yesNo(leaf(root, 'registerStatus')) });
}

/** The document with our server in it. @param {string} xml @param {{ address: string, port: number, deviceId: string, key: string }} to */
function withServer(xml, { address, port, deviceId, key }) {
  const root = rootOf(xml);
  if (['enabled', 'addressingFormatType', 'portNo', 'deviceID'].some((name) => leaf(root, name) === undefined)) throw new IsapiError('NOT_SUPPORTED', NOT_KNOWN);
  const isAddress = isIP(address) === 4;
  const steps = [
    ['enabled', 'true'],
    ['addressingFormatType', isAddress ? 'ipaddress' : 'hostname'],
    [isAddress ? 'ipAddress' : 'hostName', address, 'addressingFormatType'],
    ['portNo', port],
    ['deviceID', deviceId],
    ['protocolVersion', VERSION_5, leaf(root, 'registerStatus') === undefined ? 'deviceID' : 'registerStatus'],
    ['key', key, 'protocolVersion'],
  ];
  // The other way to name the server goes, as for a camera's or a time server's address: recorders refuse both together.
  const one = removeLeaf(xml, [isAddress ? 'hostName' : 'ipAddress']);
  return steps.reduce((doc, [name, value, after]) => setLeaf(doc, [name], value, after ? { after } : {}), one);
}

/** This model takes ISUP 5.0 with a key, as its own capabilities (or its document) say. */
async function takesKey(client, xml) {
  const named = (doc) => leaf(rootOf(doc), 'protocolVersion') !== undefined && leaf(rootOf(doc), 'key') !== undefined;
  if (named(xml)) return true;
  const caps = await client.get(`${ISUP_PATH}/capabilities`).catch(() => null);
  return caps ? named(bodyText(caps)) : false;
}

/** Whether this model can be given a name instead of an IP address; null when it does not say. */
async function takesName(client) {
  const caps = await client.get(`${ISUP_PATH}/capabilities`).catch(() => null);
  if (!caps) return null;
  const options = /<(?:\w+:)?addressingFormatType\b[^>]*\bopt="([^"]*)"/.exec(bodyText(caps))?.[1];
  return options ? options.split(',').some((o) => o.trim() === 'hostname') : null;
}

const ipv4Of = async (name) => (await lookup(name, { family: 4 })).address;

/** @param {{ get: Function, put: Function }} client @param {{ findIp?: (name: string) => Promise<string> }} [deps] */
export function hikvisionLink(client, { findIp = ipv4Of } = {}) {
  const read = async () => {
    try {
      return bodyText(await client.get(ISUP_PATH));
    } catch (err) {
      if (['NOT_FOUND', 'BAD_RESPONSE'].includes(err?.code)) throw new IsapiError('NOT_SUPPORTED', NOT_KNOWN);
      throw err;
    }
  };
  const write = async (xml) => {
    try {
      return await putXml(client, ISUP_PATH, xml);
    } catch (err) {
      // "Not allowed" is also what recorders answer to settings they don't like: their own word says which.
      if (!err?.reason || NO_RIGHT.test(err.reason)) throw err;
      throw Object.assign(new IsapiError('REJECTED', `The recorder refused the new settings. It says: ${err.reason}.`), { answer: err.answer ?? '' });
    }
  };
  return Object.freeze({
    kind: 'isup',
    read,
    describe: async (xml) => Object.freeze({ now: linkOf(xml), hikConnect: await readHikConnect(client) }),
    /** Whether a recorder of this kind can be set up from here, asked before anything is changed. */
    check: async (xml) => { if (!(await takesKey(client, xml))) throw new IsapiError('NOT_SUPPORTED', NOT_KNOWN); },
    withServer,
    /** Some models use new ISUP settings only after a restart; their answer to the change says so. */
    restart: () => putXml(client, RESTART_PATH, ''),
    /**
     * The ways to name our server that are worth trying, best first. Some models take an IP address only and
     * refuse the whole form with a name in it; a refused form changes nothing on the recorder.
     */
    async waysTo(to) {
      if (isIP(to.address)) return [to];
      const canName = await takesName(client);
      const ip = canName === true ? null : await findIp(to.address).catch(() => null);
      const byIp = ip ? [{ ...to, address: ip }] : [];
      return canName === false && byIp.length ? byIp : [to, ...byIp];
    },
    /** Everything about a refused form, for the log: forms differ between models. Never the key. */
    async refusalForLog(sent, before, err) {
      const safe = (xml) => (leaf(rootOf(xml), 'key') === undefined ? xml : setLeaf(xml, ['key'], '(hidden)')).replace(/\s+/g, ' ').slice(0, 2500);
      const caps = await client.get(`${ISUP_PATH}/capabilities`).then(bodyText, (e) => `none (${e?.code})`);
      return `Sent: ${safe(sent)} It had: ${safe(before)} It answered: ${err.answer} It allows: ${caps.replace(/\s+/g, ' ').slice(0, 2500)}`;
    },
    write,
    /** The key is left out: recorders send stars for it, and those must never become the key. So is the unused way to name the server. */
    restore: (xml) => write(removeLeaf(removeLeaf(xml, ['key']), [leaf(rootOf(xml), 'addressingFormatType') === 'hostname' ? 'ipAddress' : 'hostName'])),
    isSet: (xml, to) => { const l = linkOf(xml); return l.enabled && l.address === to.address && l.port === to.port && l.deviceId === to.deviceId; },
    /** The settings from before: what the recorder reported about itself then is left out. */
    isSame: (a, b) => { const [x, y] = [linkOf(a), linkOf(b)]; return x.enabled === y.enabled && x.address === y.address && x.port === y.port && x.deviceId === y.deviceId; },
  });
}
