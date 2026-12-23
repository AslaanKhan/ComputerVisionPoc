// A CP Plus recorder's Auto Connect (the DVRIP table's RegisterServer), read and changed with the same
// commands its own web page uses, tried on a real recorder on 2026-12-21. This firmware keeps one
// server, so connecting to ours replaces the one there.
import { IsapiError } from '../isapi/client.js';
import { cpplusAdapter } from '../settings-change/cpplus-adapter.js';

const DVRIP = Object.freeze({ cpplus: Object.freeze({ table: 'DVRIP', path: () => [] }) });
const NOT_KNOWN = "This recorder's Auto Connect settings can't be changed from here. Set them on the recorder's own page instead.";

const registerOf = (table) => (table?.RegisterServer && typeof table.RegisterServer === 'object' ? table.RegisterServer : null);
const serverOf = (table) => registerOf(table)?.Servers?.[0] ?? null;

function linkOf(table, states = []) {
  const server = serverOf(table);
  const state = states.find((s) => s?.IsOnline === true) ?? states[0];
  return Object.freeze({
    enabled: registerOf(table)?.Enable === true,
    address: String(server?.Address ?? ''), port: Number(server?.Port) || null,
    deviceId: String(registerOf(table)?.DeviceID ?? ''),
    connected: typeof state?.IsOnline === 'boolean' ? state.IsOnline : null,
  });
}

/** @param {{ rpc: Function }} session */
export function cpplusLink(session) {
  const adapter = cpplusAdapter(session);
  const write = async (table) => { await adapter.write(DVRIP, 0, table); };
  return Object.freeze({
    kind: 'autoConnect',
    read: () => adapter.read(DVRIP),
    async describe(table) {
      const reply = await session.rpc('DVRIP.getAutoRegisterState', {}).catch(() => null);
      return Object.freeze({ now: linkOf(table, Array.isArray(reply?.params?.States) ? reply.params.States : []), hikConnect: null });
    },
    check: async (table) => { if (!registerOf(table) || !Array.isArray(registerOf(table).Servers)) throw new IsapiError('NOT_SUPPORTED', NOT_KNOWN); },
    withServer(table, { address, port, deviceId }) {
      const register = registerOf(table);
      const [first, ...others] = register.Servers;
      return { ...table, RegisterServer: { ...register, Enable: true, DeviceID: deviceId, Servers: [{ ...first, Address: address, Port: port }, ...others] } };
    },
    write,
    restore: write,
    isSet: (table, to) => { const l = linkOf(table); return l.enabled && l.address === to.address && l.port === to.port && l.deviceId === to.deviceId; },
    isSame: (a, b) => JSON.stringify(registerOf(a)) === JSON.stringify(registerOf(b)),
  });
}
