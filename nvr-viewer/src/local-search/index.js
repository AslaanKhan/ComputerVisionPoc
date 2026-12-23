// "Found on this network" (the desktop app's engine only, NVR_APP_LOCAL_SEARCH=1): looks for recorders and
// cameras so nobody has to type an address. It asks and looks, and never signs in: wrong logins lock a
// recorder's user, so the person types the one login after picking a recorder.
import os from 'node:os';
import { probePort, brandFromResponse, DEFAULT_SDK_PORT } from '../detect/probe.js';
import { headerValues, parseChallenge } from '../isapi/digest.js';
import { httpRequest } from '../http/request.js';
import { hikvisionQuestion, onvifQuestion, readHikvisionAnswer, readOnvifAnswer } from './answers.js';
import { askEveryone, networksOf } from './network.js';

const HIKVISION_PORT = 37020;
const ONVIF_PORT = 3702;
const ANSWER_MS = 3500;
const DAHUA_PORT = 37777;
const HIKVISION_SDK_PORT = 8000;
const RTSP_PORT = 554;
/** Open on recorders and cameras, and on little else. */
const LOOK_PORTS = Object.freeze([DEFAULT_SDK_PORT, DAHUA_PORT, HIKVISION_SDK_PORT, RTSP_PORT]);
const LOOK_MS = 1200;
const AT_ONCE = 200;
const CLOSER_MS = 2500;
const PAGE_MS = 3000;
const HTTPS_PLACE = /^https:\/\/([^/:]+)(?::(\d{1,5}))?(?:\/|$)/i;

async function inTurns(items, atOnce, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(atOnce, queue.length) }, async () => { while (queue.length) await work(queue.shift()); }));
}

/**
 * What the recorder's own web page says about itself without a login.
 * @returns {Promise<{ brand: string|null, kind: string|null, tag: string, httpPort: number, useHttps: boolean }>}
 *   tag: the start of a Hikvision serial number, to tell two alike apart; the port is where its page really is
 */
export async function readPage({ host, port, useHttps }, request = httpRequest) {
  const base = `${useHttps ? 'https' : 'http'}://${host}:${port}`;
  const get = (path) => request({ method: 'GET', url: base + path, timeoutMs: PAGE_MS }).catch(() => null);
  const page = await get('/');
  const moved = !useHttps && page?.status >= 300 && page.status < 400 ? HTTPS_PLACE.exec(String(page.headers?.location ?? '')) : null;
  if (moved && moved[1] === host) return readPage({ host, port: Number(moved[2] ?? 443), useHttps: true }, request);
  const at = { httpPort: port, useHttps };
  const title = /<title>([^<]{0,120})/i.exec(page?.body ? page.body.toString('utf8') : '')?.[1] ?? '';
  const kind = /NVR|DVR|XVR/i.test(title) ? 'recorder' : null;
  if (/cp[\s-]?plus/i.test(title)) return { brand: 'cpplus', kind, tag: '', ...at };
  const asked = await get('/ISAPI/System/deviceInfo');
  // "Not found" is what most web pages say, a router's too: no sign of a brand.
  const realm = headerValues(asked?.rawHeaders ?? [], 'www-authenticate').map(parseChallenge).find((c) => c?.realm)?.realm ?? '';
  return { brand: asked && asked.status !== 404 ? brandFromResponse(asked) : null, kind, tag: /\(([A-Z0-9]{4,9})\)$/.exec(realm)?.[1] ?? '', ...at };
}

/**
 * @param {{ store: { list: () => Promise<object[]> }, interfaces?: () => object, ask?: typeof askEveryone,
 *   probe?: typeof probePort, page?: typeof readPage, logger?: { info: Function } }} deps
 */
export function createLocalSearch({ store, interfaces = os.networkInterfaces, ask = askEveryone, probe = probePort, page = readPage, logger = { info() {} } }) {
  let running = null;

  /** One device: the ports that matter, looked at calmly, and its web page. Null when it is something else. */
  async function closer(host, said) {
    const ports = [...LOOK_PORTS, 80, 443];
    const answers = await Promise.all(ports.map((port) => probe(host, port, CLOSER_MS)));
    const isOpen = new Set(ports.filter((_, i) => answers[i]));
    const firstPort = said?.httpPort ?? (isOpen.has(80) ? 80 : isOpen.has(443) ? 443 : null);
    const firstHttps = !said?.httpPort && !isOpen.has(80) && isOpen.has(443);
    const seen = firstPort ? await page({ host, port: firstPort, useHttps: firstHttps }) : { brand: null, kind: null, tag: '', httpPort: null, useHttps: false };
    const brand = said?.brand ?? (isOpen.has(DEFAULT_SDK_PORT) ? 'cpplus' : null) ?? seen.brand ?? (isOpen.has(DAHUA_PORT) ? 'dahua' : null);
    // Port 8000 alone is also many a developer's web server.
    if (!said && !brand && !isOpen.has(RTSP_PORT)) return null;
    return Object.freeze({
      address: host, brand, model: said?.model ?? '', kind: said?.kind ?? seen.kind ?? null, needsSetup: said?.needsSetup === true,
      tag: seen.tag, httpPort: seen.httpPort, useHttps: seen.useHttps, sdkPort: isOpen.has(DEFAULT_SDK_PORT) ? DEFAULT_SDK_PORT : null,
    });
  }

  async function searchOne(network) {
    const candidates = new Set();
    const [hikvision, onvif] = await Promise.all([
      ask({ address: network.address, port: HIKVISION_PORT, question: hikvisionQuestion, read: readHikvisionAnswer, waitMs: ANSWER_MS }),
      ask({ address: network.address, port: ONVIF_PORT, question: onvifQuestion, read: readOnvifAnswer, waitMs: ANSWER_MS }),
      inTurns(network.hosts.flatMap((host) => LOOK_PORTS.map((port) => [host, port])), AT_ONCE, async ([host, port]) => { if (await probe(host, port, LOOK_MS)) candidates.add(host); }),
    ]);
    const said = new Map([...onvif, ...hikvision]);
    const found = [];
    await inTurns(new Set([...said.keys(), ...candidates]), 8, async (host) => { found.push(await closer(host, said.get(host))); });
    return found.filter(Boolean);
  }

  async function search() {
    const networks = networksOf(interfaces());
    const all = (await Promise.all(networks.map(searchOne))).flat();
    const byAddress = new Map(all.map((d) => [d.address, d]));
    const saved = new Map((await store.list()).filter((n) => n.host).map((n) => [n.host, n.name]));
    const devices = [...byAddress.values()].map((d) => ({ ...d, savedAs: saved.get(d.address) ?? null }))
      .sort((a, b) => a.address.localeCompare(b.address, 'en', { numeric: true }));
    logger.info(`Search of this network: ${devices.length} found.`);
    return Object.freeze({ devices, networks: networks.map(({ from, to }) => ({ from, to })) });
  }

  return Object.freeze({
    /** Two windows asking at once share one search. */
    run() {
      running ??= search().finally(() => { running = null; });
      return running;
    },
  });
}
