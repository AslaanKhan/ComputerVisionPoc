// "Watch from anywhere": a recorder of this PC is also connected to our server, so it can be watched away
// from this network. Three steps, each undone when a later one fails: the server gets an entry that waits
// for the recorder, the recorder is told to connect there (its settings from before are kept by the
// engine), and the two are shown as one from then on.
import { randomInt } from 'node:crypto';

const KEY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
/** Some recorders (DS-7632NI-K2) refuse the whole form when the key is longer than 12. */
const KEY_LENGTH = 12;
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
  NO_ANSWER: "Our server didn't answer, so nothing was changed on the recorder. Try again in a moment.",
  KEY: "If another service used ISUP on it, that service's key may have to be typed in again on the recorder.",
  TAKEN: 'A recorder with this ID is already on our server. If it is this one, ask whoever added it to give you access.',
});

/**
 * @param {{ memory: { get: Function, set: Function }, serverUrl: string, earlierHosts?: readonly string[], logger?: { warn: Function } }} deps
 *   earlierHosts: other addresses of the same server; a recorder set to one of them is connected to ours
 *   memory "published": { [local id]: { serverId, orgId } }, or { pending, orgId } from just before our server
 *   is asked for an entry until its answer is known (pending: the Recorder ID asked for)
 * @returns {(ctx: object, parts: string[]) => Promise<object|null>}  answers /api/desktop/recorders/<id>/connection
 */
export function createPublisher({ memory, serverUrl, earlierHosts = [], logger = { warn() {} } }) {
  const address = new URL(serverUrl).hostname;
  const published = () => memory.get('published') ?? {};
  const note = (id, value) => { const { [id]: _old, ...rest } = published(); memory.set('published', value ? { ...rest, [id]: value } : rest); };

  /** The server recorder behind a local one, when it still exists as far as this PC knows. */
  const serverIdOf = (gateway, id) => published()[id]?.serverId ?? gateway.pairing.serverOf(id);

  const serverList = async (gateway) => {
    const got = await gateway.server.call('GET', '/api/nvrs').catch(() => null);
    return got?.json?.success ? got.json.data : null;
  };

  /** Makes the note say what our server really has: an answer may have been lost, or an admin removed the entry. */
  async function settle(gateway, id) {
    const mine = published()[id];
    if (!mine || (mine.orgId && mine.orgId !== gateway.orgId()) || !gateway.canOnServer('recorders.manage')) return;
    const list = await serverList(gateway);
    if (!list) return;
    const entry = list.find((n) => (mine.pending ? n.registrationId === mine.pending : n.id === mine.serverId));
    if (!entry) {
      note(id, null);
      if (mine.serverId) gateway.pairing.leave(mine.serverId);
    } else if (mine.pending) note(id, { serverId: entry.id, orgId: mine.orgId });
  }

  async function ports(gateway) {
    const status = (await gateway.server.call('GET', '/api/status')).json?.data;
    const port = (l) => (l?.enabled && Number.isInteger(l.port) ? l.port : null);
    return { isup: port(status?.isup), autoConnect: port(status?.autoConnect) };
  }

  /** What is connected now, and whether this can be done. Changes nothing. */
  async function look(gateway, id) {
    const [link, open] = await Promise.all([gateway.engine().call('GET', `/api/nvrs/${id}/server-link`), ports(gateway)]);
    if (!link.json?.success) return link;
    await settle(gateway, id);
    const { before, ...rest } = link.json.data;
    const isOurs = rest.now.enabled && [address, ...earlierHosts].includes(rest.now.address);
    return gateway.ok({
      ...rest, before, address, port: open[rest.kind], serverId: serverIdOf(gateway, id), isOurs,
      // The recorder is as it was, but the entry this app made is still on our server.
      unfinished: Boolean(published()[id]?.serverId) && !before && !isOurs,
      canAdd: gateway.canOnServer('recorders.manage'),
    });
  }

  async function connect(gateway, id, body) {
    const { ok, fail } = gateway;
    const nvr = gateway.localRecorder(id);
    const engine = gateway.engine();
    if (body?.confirm !== true) return fail(400, 'VALIDATION', 'Confirm the change first.');
    if (!gateway.canOnServer('recorders.manage')) return fail(403, 'PERMISSION_DENIED', "Your role on our server doesn't let you add recorders. Ask an admin.");
    const seen = await look(gateway, id);
    if (!seen.json?.success) return seen;
    const { kind, supported, port, serverId: known, now } = seen.json.data;
    if (known) return fail(409, 'CONFLICT', 'This recorder is on our server already.');
    if (!supported) return fail(409, 'NOT_SUPPORTED', "This recorder's connection settings can't be changed from here. Set them on the recorder's own page.");
    if (!port) return fail(409, 'NOT_SUPPORTED', TEXT.OFF);
    const overview = await engine.call('GET', `/api/nvrs/${id}/overview`);
    const deviceId = recorderIdFrom(overview.json?.data?.device?.serialNumber);
    if (!deviceId) return fail(409, 'NOT_SUPPORTED', TEXT.NO_SERIAL);
    // Known to be free before we ask: an entry found after a lost answer is then the one we asked for.
    const list = await serverList(gateway);
    if (!list || published()[id]?.pending) return fail(503, 'OFFLINE', TEXT.NO_ANSWER);
    if (list.some((n) => n.registrationId === deviceId)) return fail(409, 'CONFLICT', TEXT.TAKEN);

    const login = { username: String(body.username ?? ''), password: String(body.password ?? '') };
    if (kind === 'autoConnect') {
      // Checked on this network first, once: the server must never try a wrong password on the recorder.
      const { host, vendor, httpPort, rtspPort, sdkPort, useHttps } = nvr;
      const tried = await engine.call('POST', '/api/nvrs/test', { body: { name: nvr.name, host, vendor, httpPort, rtspPort, sdkPort, useHttps, ...login } });
      if (!tried.json?.success) return tried.json?.code === 'AUTH_FAILED' ? fail(409, 'AUTH_FAILED', TEXT.LOGIN) : tried;
    }
    const key = makeKey();
    const orgId = gateway.orgId();
    note(id, { pending: deviceId, orgId });
    const added = await gateway.server.call('POST', '/api/nvrs', { body: {
      name: nvr.name, registrationId: deviceId, ...(kind === 'isup' ? { vendor: 'hikvision', isupKey: key } : { vendor: 'cpplus', ...login }),
    } }).catch(() => null);
    if (added?.json?.success) note(id, { serverId: added.json.data.id, orgId });
    else if (added && added.status < 500) {
      note(id, null);
      return /already used|already uses/.test(JSON.stringify(added.json ?? '')) ? fail(409, 'CONFLICT', TEXT.TAKEN) : added;
    } else await settle(gateway, id);
    const serverId = published()[id]?.serverId;
    if (!serverId) return fail(503, 'OFFLINE', TEXT.NO_ANSWER);

    const done = await engine.call('POST', `/api/nvrs/${id}/server-link`, { body: { address, port, deviceId, ...(kind === 'isup' ? { key } : {}), confirm: true } })
      .catch((err) => fail(503, 'UNAVAILABLE', err.message));
    if (!done.json?.success) {
      const undone = await putBack(gateway, id).catch(() => null);
      const isBack = undone?.json?.success === true;
      return fail(done.status, done.json?.code ?? 'FAILED', `${done.json?.error ?? 'The recorder could not be changed.'} ${isBack ? `Everything is as it was before.${kind === 'isup' && now.enabled && undone.json.data.wasChanged ? ` ${TEXT.KEY}` : ''}` : 'Its earlier settings are kept: choose “Put it back” once the recorder answers.'}`);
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

  /** Why the entry on our server can't be removed by this person now, or null. Asked before the recorder is touched. */
  function entryProblem({ fail, orgId, orgName, canOnServer }, { orgId: itsOrg }) {
    if (itsOrg && itsOrg !== orgId()) {
      const name = orgName(itsOrg);
      return fail(409, 'OTHER_ORG', `This recorder was connected for ${name || 'another organisation'}. ${name ? `Switch to ${name}` : 'Sign in with an account of that organisation'}, then put it back.`);
    }
    return canOnServer('recorders.manage') ? null : fail(403, 'PERMISSION_DENIED', "Your role on our server doesn't let you remove recorders there. Ask an admin.");
  }

  /**
   * The recorder's settings from before go back, and its entry leaves the server.
   * recorderOnly: the entry stays (someone who may remove it does that later).
   */
  async function putBack(gateway, id, { recorderOnly = false } = {}) {
    await settle(gateway, id);
    const entry = recorderOnly ? null : published()[id];
    const problem = entry ? entryProblem(gateway, entry) : null;
    if (problem) return problem;
    if (entry?.pending) return gateway.fail(503, 'OFFLINE', TEXT.NO_ANSWER);
    const back = await gateway.engine().call('DELETE', `/api/nvrs/${id}/server-link`);
    // Nothing kept: the recorder was not changed (it refused before), so only the entry is left to remove.
    if (!back.json?.success && back.json?.code !== 'NOT_FOUND') return back;
    const mine = entry?.serverId;
    if (mine) {
      const gone = await gateway.server.call('DELETE', `/api/nvrs/${mine}`).catch((err) => gateway.fail(503, 'OFFLINE', err.message));
      if (gone.status >= 400 && gone.status !== 404) return gateway.fail(gone.status, gone.json?.code ?? 'FAILED', `The recorder's earlier settings are back, but its entry is still on our server: ${gone.json?.error ?? 'try again.'}`);
      note(id, null);
      gateway.pairing.leave(mine);
    }
    return gateway.ok({ now: back.json?.data?.now ?? null, removed: Boolean(mine), wasChanged: back.json?.data?.wasChanged === true, needsRestart: back.json?.data?.needsRestart === true });
  }

  return async (ctx, [id, what, more]) => {
    const { gateway, req } = ctx;
    if (what !== 'connection' || !gateway.localRecorder(id)) return null;
    if (!gateway.engine()) return gateway.fail(503, 'UNAVAILABLE', 'The part of this app that talks to recorders on this network is not running.');
    if (more === 'progress') return req.method === 'GET' ? progress(gateway, id) : null;
    if (more === 'restart' && req.method === 'POST') return gateway.engine().call('POST', `/api/nvrs/${id}/server-link/restart`, { body: { confirm: (await ctx.body())?.confirm === true } });
    if (more) return null;
    if (req.method === 'GET') return look(gateway, id);
    if (req.method === 'POST') {
      const failed = (code, why) => logger.warn(`Watch from anywhere, ${gateway.localRecorder(id)?.name ?? id}: ${code}: ${why}`);
      try {
        const done = await connect(gateway, id, await ctx.body());
        if (!done.json?.success) failed(done.json?.code ?? done.status, done.json?.error ?? 'no answer');
        return done;
      } catch (err) {
        failed(err?.code ?? err?.name, err?.message);
        throw err;
      }
    }
    return req.method === 'DELETE' ? putBack(gateway, id, { recorderOnly: (await ctx.body())?.recorderOnly === true }) : null;
  };
}
