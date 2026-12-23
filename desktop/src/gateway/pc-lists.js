// Saved views and wall tours that use a recorder kept on this PC stay on this PC: our server does not
// know that recorder, and nobody else could open them. The page sees one list; a save is split again.
// The page's list version is one number made of both sides' versions, so its own check for "someone
// else changed this" keeps working.

/** The server's version times this, plus this PC's (which starts again from 0 after as many saves). */
const PC_VERSIONS = 1_000_000;
const VERSION_RE = /^"?(\d{1,15})"?$/;

const same = (a, b) => canonical(a) === canonical(b);

/** Views and tours name recorders by id; one that has since been matched to the server's goes by that. */
const renamed = (items, serverOf) => JSON.parse(JSON.stringify(items), (key, value) => (
  (key === 'nvrId' || key === 'id') && typeof value === 'string' ? serverOf(value) ?? value : value));

/** Whether a view or tour uses something only this PC has. */
function usesPc(item, { isLocal, pcViewIds }) {
  if (item.tiles?.some((t) => t && isLocal(t.nvrId))) return true;
  return Boolean(item.steps?.some((s) => (s.kind === 'recorder' ? isLocal(s.id) : pcViewIds.has(s.id))));
}

/**
 * @param {{ key: 'views'|'tours', server: { call: Function }, memory: { get: Function, set: Function },
 *   serverOf: (localId: string) => string|null, isLocal: (id: string) => boolean,
 *   validate: (body: object) => ({ ok: true, value: object[] } | { ok: false, issues: object[] }) }} deps
 */
export function createPcList({ key, server, memory, serverOf, isLocal, validate }) {
  const path = `/api/${key}`;
  const stored = () => memory.get(`pc-${key}`) ?? { items: [], version: 0 };
  const pcItems = () => renamed(stored().items, serverOf);
  const pcViewIds = () => new Set((memory.get('pc-views')?.items ?? []).map((v) => v.id));
  const answer = (status, json, headers = {}) => ({ status, json, headers });

  /** The server's list, or an empty one while it refuses (no right to views) or does not answer. */
  async function readServer() {
    const got = await server.call('GET', path).catch(() => null);
    const list = got?.json?.success ? got.json.data : null;
    return { got, items: list?.[key] ?? [], version: list?.version ?? 0, readable: Boolean(list) };
  }

  const envelope = (items, serverVersion, pcVersion, headers) => {
    const version = serverVersion * PC_VERSIONS + (pcVersion % PC_VERSIONS);
    return answer(200, { success: true, data: { [key]: items, version }, error: null }, { ...headers, etag: `"${version}"` });
  };

  async function read() {
    const pc = stored();
    const there = await readServer();
    if (!there.readable && there.got && pc.items.length === 0) return answer(there.got.status, there.got.json);
    return envelope([...there.items, ...pcItems()], there.version, pc.version);
  }

  const refuse = (status, code, error, extra = {}) => answer(status, { success: false, data: null, error, code, ...extra });

  /** @param {object} body  the page's whole list @param {string|undefined} ifMatch */
  async function save(body, ifMatch) {
    const checked = validate(body);
    if (!checked.ok) return refuse(400, 'VALIDATION', `These ${key} couldn't be saved. Please check them and try again.`, { details: { issues: checked.issues } });
    const pc = stored();
    const known = new Set(pc.items.map((i) => i.id));
    const context = { isLocal, pcViewIds: pcViewIds() };
    const isPc = (item) => known.has(item.id) || usesPc(item, context);
    const forPc = checked.value.filter(isPc);
    const forServer = checked.value.filter((i) => !isPc(i));
    const asked = VERSION_RE.exec(String(ifMatch ?? ''));
    const based = asked ? { server: Math.floor(Number(asked[1]) / PC_VERSIONS), pc: Number(asked[1]) % PC_VERSIONS } : null;
    const pcChanged = !same(forPc, pcItems());
    if (pcChanged && based && based.pc !== pc.version % PC_VERSIONS) {
      return refuse(409, 'STALE', `The ${key} changed in another window while you were editing. The latest ones are shown now, so you can make your change again.`);
    }
    let there = await readServer();
    // The server takes its list only when it really changed: saving a view of this PC needs no right there.
    if (!same(forServer, there.items)) {
      const saved = await server.call('PUT', path, { body: { [key]: forServer }, headers: based ? { 'if-match': `"${based.server}"` } : {} });
      if (!saved.json?.success) return answer(saved.status, saved.json);
      there = { items: saved.json.data[key], version: saved.json.data.version ?? 0 };
    }
    const next = pcChanged ? { items: forPc, version: pc.version + 1 } : pc;
    if (pcChanged) memory.set(`pc-${key}`, next);
    return envelope([...there.items, ...pcItems()], there.version, next.version);
  }

  return Object.freeze({ read, save });
}

/** One text per list, whatever order the keys come in (the database gives them back in its own). */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  // The times are stamped by whoever keeps the list, so they say nothing about a change.
  const keys = Object.keys(value).filter((k) => value[k] !== undefined && k !== 'updatedAt' && k !== 'createdAt').sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
