// "Found on this network" (the desktop app's engine only, NVR_APP_LOCAL_SEARCH=1): looks for recorders and
// cameras so nobody has to type an address. It asks and looks, and never signs in: wrong logins lock a
// recorder's user, so the person types the one login after picking a recorder.
import os from 'node:os';
import { probePort, brandFromResponse, DEFAULT_SDK_PORT } from '../detect/probe.js';
import { headerValues, parseChallenge } from '../isapi/digest.js';
import { httpRequest } from '../http/request.js';
import { hikvisionQuestion, kindOfModel, onvifQuestion, readHikvisionAnswer, readOnvifAnswer } from './answers.js';
import { askEveryone, MAX_RANGES, namedNetworks, networksOf } from './network.js';
import { IsapiError } from '../isapi/client.js';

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
/** Over all networks together. */
const ALL_AT_ONCE = 800;
const CLOSER_MS = 2500;
const PAGE_MS = 3000;
const CLOSER_AT_ONCE = 16;
/** What is found by then is the answer: the app stops waiting after 30 seconds. */
const SEARCH_MS = 25_000;
/** Where Hikvision's own web page sends a browser. */
const HIKVISION_PAGE = /\/doc\/page\/login\.asp/i;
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
  const html = page?.body ? page.body.toString('utf8') : '';
  const title = /<title>([^<]{0,120})/i.exec(html)?.[1] ?? '';
  const kind = /NVR|DVR|XVR/i.test(title) ? 'recorder' : null;
  if (/cp[\s-]?plus/i.test(title)) return { brand: 'cpplus', kind, tag: '', ...at };
  const asked = await get('/ISAPI/System/deviceInfo');
  // "Not found" is what most web pages say, a router's too: no sign of a brand.
  const realm = headerValues(asked?.rawHeaders ?? [], 'www-authenticate').map(parseChallenge).find((c) => c?.realm)?.realm ?? '';
  const known = asked && asked.status !== 404 ? brandFromResponse(asked) : null;
  // Newer recorders name no brand in their login question, but their page is Hikvision's and they know its commands.
  const brand = known ?? (asked?.status === 401 && HIKVISION_PAGE.test(html) ? 'hikvision' : null);
  return { brand, kind: kind ?? (/^IP Camera/i.test(realm) ? 'camera' : /^DS-/i.test(realm) ? kindOfModel(realm) : null), tag: /\(([A-Z0-9]{4,9})\)$/.exec(realm)?.[1] ?? '', ...at };
}

/**
 * @param {{ store: { list: () => Promise<object[]> }, interfaces?: () => object, ask?: typeof askEveryone,
 *   probe?: typeof probePort, page?: typeof readPage, nearby?: (interfaces: object) => Promise<string[]>, logger?: { info: Function } }} deps
 */
export function createLocalSearch({ store, interfaces = os.networkInterfaces, ask = askEveryone, probe = probePort, page = readPage, nearby = async () => [], logger = { info() {} }, searchMs = SEARCH_MS }) {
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

  /** Puts what it finds in `found` as it goes. */
  async function searchOne(network, found, atOnce) {
    const candidates = new Set();
    // A question to everyone stays on this PC's own network, so on another one only the looking is left.
    const askHere = (opts) => (network.address ? ask({ address: network.address, waitMs: ANSWER_MS, ...opts }) : new Map());
    const [hikvision, onvif] = await Promise.all([
      askHere({ port: HIKVISION_PORT, question: hikvisionQuestion, read: readHikvisionAnswer }),
      askHere({ port: ONVIF_PORT, question: onvifQuestion, read: readOnvifAnswer }),
      inTurns(network.hosts.flatMap((host) => LOOK_PORTS.map((port) => [host, port])), atOnce, async ([host, port]) => { if (await probe(host, port, LOOK_MS)) candidates.add(host); }),
    ]);
    const said = new Map([...onvif, ...hikvision]);
    await inTurns(new Set([...said.keys(), ...candidates]), CLOSER_AT_ONCE, async (host) => { const device = await closer(host, said.get(host)); if (device) found.push(device); });
  }

  async function search(named) {
    const adapters = interfaces();
    const own = networksOf(adapters);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, searchMs, true); });
    const all = [...own, ...named, ...namedNetworks(await nearby(adapters)).ranges];
    const networks = all.filter((n, i) => all.findIndex((o) => o.from === n.from && o.to === n.to) === i); // the first one wins: this PC's own
    const found = networks.map(() => []);
    const atOnce = Math.min(AT_ONCE, Math.ceil(ALL_AT_ONCE / Math.max(1, networks.length)));
    const isPartial = await Promise.race([Promise.all(networks.map((n, i) => searchOne(n, found[i], atOnce))).then(() => false), late]).finally(() => clearTimeout(timer));
    // This PC's own networks last, so they win: only there does a device say its model and whether it is set up.
    const byAddress = new Map(found.toReversed().flat().map((d) => [d.address, d]));
    const saved = new Map((await store.list()).filter((n) => n.host).map((n) => [n.host, n.name]));
    const devices = [...byAddress.values()].map((d) => ({ ...d, savedAs: saved.get(d.address) ?? null }))
      .sort((a, b) => a.address.localeCompare(b.address, 'en', { numeric: true }));
    logger.info(`Search of ${networks.length} network(s), ${networks.map((n) => n.from).join(', ') || 'none'}: ${devices.length} found.`);
    return Object.freeze({ devices, networks: networks.map(({ from, to }) => ({ from, to })), isPartial });
  }

  return Object.freeze({
    /**
     * Two windows asking for the same at once share one search.
     * @param {{ ranges?: string[] }} [opts]  other networks to look at too, as the person wrote them
     */
    async run({ ranges = [] } = {}) {
      const { ranges: named, bad } = namedNetworks(ranges);
      if (bad.length) throw new IsapiError('VALIDATION', `"${bad[0]}" is not a network that can be searched. Write it like 192.168.3.x.`);
      if (named.length > MAX_RANGES) throw new IsapiError('VALIDATION', `Search at most ${MAX_RANGES} other networks at once.`);
      const key = named.map((n) => n.from).join();
      if (running?.key !== key) {
        const mine = { key, result: search(named) };
        running = mine;
        const over = () => { if (running === mine) running = null; };
        mine.result.then(over, over);
      }
      return running.result;
    },
  });
}
