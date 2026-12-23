// The same recorder can be on our server and also added on this PC. It is then shown once, as the
// server's, and its video comes straight from the recorder while this PC can reach it ("direct").
// Which two are the same is learnt from the serial number each one gives; nothing is asked of the server
// while no recorder is kept on this PC.

const CHECK_MS = 20_000;
/** A recorder whose serial number could not be read is asked again after this long. */
const RETRY_MS = 10 * 60_000;
const MIN_SERIAL_CHARS = 6;

/** Serial numbers as compared: some answers pad them or change the case. */
const cleanSerial = (value) => {
  const text = String(value ?? '').trim().toUpperCase();
  return text.length >= MIN_SERIAL_CHARS ? text : '';
};

/**
 * @param {{ server: { call: Function }, engine: () => ({ call: Function }|null),
 *   memory: { get: (key: string) => any, set: (key: string, value: unknown) => void },
 *   now?: () => number, checkMs?: number, onChange?: () => void }} deps
 *   memory keys: pairs { [server id]: local id }, serials { [side:id:updatedAt]: serial }
 */
export function createPairing({ server, engine, memory, now = Date.now, checkMs = CHECK_MS, onChange = () => {} }) {
  let pairs = Object.freeze({ ...(memory.get('pairs') ?? {}) });
  let serials = Object.freeze({ ...(memory.get('serials') ?? {}) });
  const direct = new Map();
  const failedAt = new Map();
  /** Local recorders' saved versions, and the version whose login was refused: it is not tried again by itself. */
  let versions = new Map();
  const refused = new Map();
  let matching = null;
  let timer = null;

  function setPairs(next) {
    if (JSON.stringify(next) === JSON.stringify(pairs)) return;
    pairs = Object.freeze(next);
    memory.set('pairs', pairs);
    onChange();
  }

  /** One recorder's serial number, read once per saved version of it; '' when it is not known now. */
  async function serialOf(side, backend, nvr) {
    const key = `${side}:${nvr.id}:${nvr.updatedAt ?? ''}`;
    if (serials[key]) return serials[key];
    if (now() - (failedAt.get(key) ?? -Infinity) < RETRY_MS) return '';
    const answer = await backend.call('GET', `/api/nvrs/${nvr.id}/overview`).catch(() => null);
    const serial = cleanSerial(answer?.json?.data?.device?.serialNumber);
    if (!serial) {
      // A wrong login is never repeated by itself: several lock the recorder's user.
      const isRefused = answer?.json?.code === 'AUTH_FAILED';
      if (isRefused && side === 'pc') refused.set(nvr.id, nvr.updatedAt);
      failedAt.set(key, isRefused ? Infinity : now());
      return '';
    }
    serials = Object.freeze({ ...Object.fromEntries(Object.entries(serials).filter(([k]) => !k.startsWith(`${side}:${nvr.id}:`))), [key]: serial });
    memory.set('serials', serials);
    return serial;
  }

  async function match(serverNvrs, localNvrs) {
    const engineNow = engine();
    const taken = new Set(Object.values(pairs));
    const free = localNvrs.filter((n) => !taken.has(n.id));
    if (!engineNow || !free.length) return;
    const bySerial = new Map();
    for (const nvr of free) {
      const serial = await serialOf('pc', engineNow, nvr);
      if (serial) bySerial.set(serial, nvr.id);
    }
    if (!bySerial.size) return;
    for (const nvr of serverNvrs.filter((n) => !pairs[n.id])) {
      const localId = bySerial.get(await serialOf('server', server, nvr));
      if (!localId) continue;
      setPairs({ ...pairs, [nvr.id]: localId });
      bySerial.forEach((id, serial) => { if (id === localId) bySerial.delete(serial); });
      await check(localId);
    }
  }

  /** Whether this PC reaches a local recorder now. */
  const isRefused = (localId) => refused.has(localId) && refused.get(localId) === versions.get(localId);

  async function check(localId) {
    if (isRefused(localId)) return false;
    const version = versions.get(localId);
    const answer = await engine()?.call('GET', `/api/nvrs/${localId}/health`).catch(() => null);
    const status = answer?.json?.data?.status;
    if (status === 'auth') refused.set(localId, version); else refused.delete(localId);
    const is = status === 'online';
    const was = direct.get(localId);
    direct.set(localId, is);
    if (was !== is) onChange();
    return is;
  }

  const checkAll = () => Promise.all(Object.values(pairs).map(check));

  return Object.freeze({
    /** This PC's recorders as saved now: one that was edited is tried again. @param {readonly { id: string, updatedAt?: string }[]} localNvrs */
    noteLocal(localNvrs) { versions = new Map(localNvrs.map((n) => [n.id, n.updatedAt])); },
    /** Its login was refused, so it is left alone until someone edits it. @param {string} localId */
    isRefused,
    /** Told both lists each time they are read: forgets pairs that no longer exist and looks for new ones. */
    seen(serverNvrs, localNvrs) {
      const here = new Set(localNvrs.map((n) => n.id));
      const there = new Set(serverNvrs.map((n) => n.id));
      setPairs(Object.fromEntries(Object.entries(pairs).filter(([s, l]) => here.has(l) && there.has(s))));
      matching ??= match(serverNvrs, localNvrs).catch(() => undefined).finally(() => { matching = null; });
      return matching;
    },
    /** The two are the same: known at once when this app connected the recorder to the server itself. */
    async join(serverId, localId) {
      setPairs({ ...pairs, [serverId]: localId });
      await check(localId);
    },
    /** The server's entry is gone: the local one stands on its own again. @param {string} serverId */
    leave(serverId) { const { [serverId]: _gone, ...rest } = pairs; setPairs(rest); },
    /** The local recorder behind a server one, or null. @param {string} serverId */
    localOf: (serverId) => pairs[serverId] ?? null,
    /** The server recorder a local one stands behind, or null. @param {string} localId */
    serverOf: (localId) => Object.entries(pairs).find(([, l]) => l === localId)?.[0] ?? null,
    isDirect: (serverId) => Boolean(pairs[serverId]) && direct.get(pairs[serverId]) === true,
    /** A direct link just failed: go through the server until the recorder answers again. */
    markDown(localId) { if (direct.get(localId)) { direct.set(localId, false); onChange(); } },
    checkAll,
    start() {
      timer ??= setInterval(() => { checkAll().catch(() => undefined); }, checkMs);
      timer.unref?.();
      return checkAll();
    },
    stop() { clearInterval(timer); timer = null; },
  });
}
