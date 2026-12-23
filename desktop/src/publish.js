// "Watch from anywhere": a recorder of this PC is also connected to our server, so it can be watched away
// from this network. Three steps, each undone when a later one fails: the server gets an entry that waits
// for the recorder, the recorder is told to connect there (its settings from before are kept by the
// engine), and the two are shown as one from then on.
import { randomInt } from 'node:crypto';

const KEY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
const KEY_LENGTH = 16;
const HIKVISION_SHORT_SERIAL = /(?:[A-Z]\d{8}|[A-Z]{2}\d{7})(?=\D*$)/;
const MAX_ID = 24;
const MIN_ID = 5;

/** A key for ISUP: typed nowhere, so only easy characters matter to the recorder. */
export const makeKey = () => Array.from({ length: KEY_LENGTH }, () => KEY_CHARS[randomInt(KEY_CHARS.length)]).join('');

/** The name the recorder signs in with: its own serial number, which no other recorder has. '' when it gave none. */
export function recorderIdFrom(serial) {
  const text = String(serial ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const id = HIKVISION_SHORT_SERIAL.exec(text)?.[0] ?? text.slice(-MAX_ID);
  return id.length >= MIN_ID ? id : '';
}

const TEXT = Object.freeze({
  LOGIN: 'The recorder did not accept this user name or password, so nothing was changed. Check them carefully: several wrong tries in a row can lock this user for a while.',
  NO_SERIAL: "The recorder didn't give its serial number, so it can't be connected from here.",
  OFF: "Our server doesn't take connections from this kind of recorder yet. Ask your installer.",
  TAKEN: 'A recorder with this ID is already on our server. If it is this one, ask whoever added it to give you access.',
});

/**
 * @param {{ memory: { get: Function, set: Function }, serverUrl: string }} deps
 *   memory "published": { [local id]: { serverId } }
 * @returns {(ctx: object, parts: string[]) => Promise<object|null>}  answers /api/desktop/recorders/<id>/connection
 */
export function createPublisher({ memory, serverUrl }) {
  const address = new URL(serverUrl).hostname;
  const published = () => memory.get('published') ?? {};
  const note = (id, value) => { const { [id]: _old, ...rest } = published(); memory.set('published', value ? { ...rest, [id]: value } : rest); };

  /** The server recorder behind a local one, when it still exists as far as this PC knows. */
  const serverIdOf = (gateway, id) => published()[id]?.serverId ?? gateway.pairing.serverOf(id);

  async function ports(gateway) {
    const status = (await gateway.server.call('GET', '/api/status')).json?.data;
    const port = (l) => (l?.enabled && Number.isInteger(l.port) ? l.port : null);
    return { isup: port(status?.isup), autoConnect: port(status?.autoConnect) };
  }

  /** What is connected now, and whether this can be done. Changes nothing. */
  async function look(gateway, id) {
    const [link, open] = await Promise.all([gateway.engine().call('GET', `/api/nvrs/${id}/server-link`), ports(gateway)]);
    if (!link.json?.success) return link;
    const { before, ...rest } = link.json.data;
    const serverId = serverIdOf(gateway, id);
    return gateway.ok({
      ...rest, before, address, port: open[rest.kind], serverId, isOurs: rest.now.enabled && rest.now.address === address,
      canAdd: gateway.canOnServer('recorders.manage'),
    });
  }

  async function connect(gateway, id, body) {
    const { ok, fail } = gateway;
    const nvr = gateway.localRecorder(id);
    const engine = gateway.engine();
    if (body?.confirm !== true) return fail(400, 'VALIDATION', 'Confirm the change first.');
    if (!gateway.canOnServer('recorders.manage')) return fail(403, 'PERMISSION_DENIED', "Your role on our server doesn't let you add recorders. Ask an admin.");
    if (serverIdOf(gateway, id)) return fail(409, 'CONFLICT', 'This recorder is on our server already.');
    const seen = await look(gateway, id);
    if (!seen.json?.success) return seen;
    const { kind, supported, port } = seen.json.data;
    if (!supported) return fail(409, 'NOT_SUPPORTED', "This recorder's connection settings can't be changed from here. Set them on the recorder's own page.");
    if (!port) return fail(409, 'NOT_SUPPORTED', TEXT.OFF);
    const overview = await engine.call('GET', `/api/nvrs/${id}/overview`);
    const deviceId = recorderIdFrom(overview.json?.data?.device?.serialNumber);
    if (!deviceId) return fail(409, 'NOT_SUPPORTED', TEXT.NO_SERIAL);

    const login = { username: String(body.username ?? ''), password: String(body.password ?? '') };
    if (kind === 'autoConnect') {
      // Checked on this network first, once: the server must never try a wrong password on the recorder.
      const { host, vendor, httpPort, rtspPort, sdkPort, useHttps } = nvr;
      const tried = await engine.call('POST', '/api/nvrs/test', { body: { name: nvr.name, host, vendor, httpPort, rtspPort, sdkPort, useHttps, ...login } });
      if (!tried.json?.success) return tried.json?.code === 'AUTH_FAILED' ? fail(409, 'AUTH_FAILED', TEXT.LOGIN) : tried;
    }
    const key = makeKey();
    const added = await gateway.server.call('POST', '/api/nvrs', { body: {
      name: nvr.name, registrationId: deviceId, ...(kind === 'isup' ? { vendor: 'hikvision', isupKey: key } : { vendor: 'cpplus', ...login }),
    } });
    if (!added.json?.success) return /already used|already uses/.test(JSON.stringify(added.json ?? '')) ? fail(409, 'CONFLICT', TEXT.TAKEN) : added;
    const serverId = added.json.data.id;
    note(id, { serverId });

    const done = await engine.call('POST', `/api/nvrs/${id}/server-link`, { body: { address, port, deviceId, ...(kind === 'isup' ? { key } : {}), confirm: true } })
      .catch((err) => fail(503, 'UNAVAILABLE', err.message));
    if (!done.json?.success) {
      const undone = await putBack(gateway, id).catch(() => null);
      const isBack = undone?.json?.success === true;
      return fail(done.status, done.json?.code ?? 'FAILED', `${done.json?.error ?? 'The recorder could not be changed.'} ${isBack ? 'Everything is as it was before.' : 'Its earlier settings are kept: choose “Put it back” once the recorder answers.'}`);
    }
    await gateway.pairing.join(serverId, id);
    return ok({ ...done.json.data, serverId, address, port });
  }

  /** How far it is: the recorder dials in by itself, usually within a minute or two. */
  async function progress(gateway, id) {
    const serverId = serverIdOf(gateway, id);
    if (!serverId) return gateway.fail(404, 'NOT_FOUND', 'This recorder is not connected to our server.');
    const [health, certificate] = await Promise.all([
      gateway.server.call('GET', `/api/nvrs/${serverId}/health`), gateway.server.call('GET', `/api/nvrs/${serverId}/certificate`),
    ]);
    const waiting = certificate.json?.data?.approved ? [] : certificate.json?.data?.waiting ?? [];
    const stage = health.json?.data?.status === 'online' ? 'connected' : waiting.length ? 'certificate' : 'waiting';
    return gateway.ok({ serverId, stage, waiting: waiting.map(({ fingerprint, ip }) => ({ fingerprint, ip })) });
  }

  /** The recorder's settings from before go back, and its entry leaves the server. */
  async function putBack(gateway, id) {
    const back = await gateway.engine().call('DELETE', `/api/nvrs/${id}/server-link`);
    // Nothing kept: the recorder was not changed (it refused before), so only the entry is left to remove.
    if (!back.json?.success && back.json?.code !== 'NOT_FOUND') return back;
    const mine = published()[id]?.serverId;
    if (mine) {
      const gone = await gateway.server.call('DELETE', `/api/nvrs/${mine}`);
      if (gone.status >= 400 && gone.status !== 404) return gateway.fail(gone.status, gone.json?.code ?? 'FAILED', `The recorder's earlier settings are back, but its entry is still on our server: ${gone.json?.error ?? 'try again.'}`);
      note(id, null);
    }
    return gateway.ok({ now: back.json?.data?.now ?? null, removed: Boolean(mine) });
  }

  return async (ctx, [id, what, more]) => {
    const { gateway, req } = ctx;
    if (what !== 'connection' || !gateway.localRecorder(id)) return null;
    if (!gateway.engine()) return gateway.fail(503, 'UNAVAILABLE', 'The part of this app that talks to recorders on this network is not running.');
    if (more === 'progress') return req.method === 'GET' ? progress(gateway, id) : null;
    if (more) return null;
    if (req.method === 'GET') return look(gateway, id);
    if (req.method === 'POST') return connect(gateway, id, await ctx.body());
    return req.method === 'DELETE' ? putBack(gateway, id) : null;
  };
}
