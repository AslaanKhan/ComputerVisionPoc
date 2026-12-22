// Live alerts and talk (src/alerts):
//   GET /api/alerts                       { events, talk, kinds, recorders, recent }
//   GET /api/alerts/stream                Server-Sent Events, "event: alert" per new alert
//   GET /api/nvrs/<id>/live-alerts        this recorder's setting (no recorder contact)
//   GET /api/nvrs/<id>/live-alerts/triggers  what its triggers report today (read only)
//   PUT /api/nvrs/<id>/live-alerts        { enabled: true, types, confirm: true } | { enabled: false }
//   GET /api/nvrs/<id>/talk               { available, reason, channels }
import { IsapiError } from '../isapi/client.js';
import { fail, ok, readJson } from './http-utils.js';
import { ALERT_TYPES, validateAlertTypes } from '../alerts/alert-types.js';
import { ORG, recorderParam } from './resolvers.js';
import { allows, allowsItem } from './list-filter.js';

/** May this principal see this alert (its camera, else its recorder)? */
const seesAlert = (context, alert) => allowsItem(context, 'alerts.view', alert.nvrId, alert.cameraNo);

const ID = '(?<id>[a-f0-9]{8})';
const KEEPALIVE_MS = 15_000;
/** How many recent alerts GET /api/alerts sends. */
const RECENT_LIMIT = 50;
/** The org a listener counts against (null with sign-in off: only the server-wide cap). */
const orgOf = (context) => (context?.principal?.kind === 'legacy' ? null : context?.snap?.org?.id ?? context?.orgId ?? null);
/** How often a listener's rights are judged again (spec §9.3). */
const RECHECK_MS = 30_000;
const STATUS = Object.freeze({ BUSY: 409, CONFLICT: 409, DEVICE_CHANGED: 409, NOT_FOUND: 404, UNREACHABLE: 503, TIMEOUT: 504, FORBIDDEN: 502 });
export const CONFIRM_TEXT = 'Turning Live alerts on changes the recorder: each chosen kind of event is set to '
  + '"Notify surveillance center". Its settings are read and kept first, and are put back when alerts are turned off.';

/** 400 VALIDATION about one field, in the standard shape (§12.9). */
const invalidField = (res, path, message) => fail(res, 400, message, { code: 'VALIDATION', details: { issues: [{ path, message }] } });

const sendError = (res, err) => {
  if (!(err instanceof IsapiError)) throw err;
  return fail(res, STATUS[err.code] ?? 502, err.message, { code: err.code });
};

/** @param {{ store: object, alerts: Awaited<ReturnType<typeof import('../alerts/index.js').createAlerts>>|null }} deps */
export function alertRoutes({ store, alerts }) {
  const isupRecorder = async (res, id) => {
    const nvr = await store.get(id);
    if (!nvr) { fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' }); return null; }
    if (!alerts || !alerts.isIsup(nvr)) { fail(res, 409, 'Live alerts and talk are only for Hikvision recorders connected through the remote-site service.', { code: 'NOT_SUPPORTED' }); return null; }
    return nvr;
  };

  async function overview({ res, context }) {
    if (!alerts) return ok(res, { events: false, talk: false, kinds: [], recorders: [], recent: [] });
    const status = await alerts.status();
    const recorders = (await store.list()).filter((n) => alerts.isIsup(n) && allows(context, 'alerts.view', n.id)).map((n) => n.id);
    // The caller's own alerts are picked before the 50 are cut, so other orgs' alerts never crowd them out.
    const mine = (a) => seesAlert(context, a);
    const recent = status.events ? alerts.hub.recent(RECENT_LIMIT, mine).filter(mine) : [];
    return ok(res, { ...status, kinds: ALERT_TYPES.map(({ key, label }) => ({ key, label })), recorders, recent });
  }

  async function stream({ req, res, context }) {
    if (!alerts || !(await alerts.status()).events) return fail(res, 409, 'Live alerts are not set up on this server.', { code: 'NOT_SUPPORTED' });
    // Each listener gets only the alerts it may see (§9.3), with its rights judged again every 30 s.
    let judged = context;
    const send = (alert) => seesAlert(judged, alert) && res.write(`event: alert\nid: ${alert.id}\ndata: ${JSON.stringify(alert)}\n\n`);
    const unsubscribe = alerts.hub.subscribe(send, { org: orgOf(context) });
    if (!unsubscribe) return fail(res, 429, 'Too many pages are listening for alerts.', { code: 'BUSY' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 5000\n\n');
    const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
    const stop = () => { clearInterval(keepalive); clearInterval(recheck); unsubscribe(); };
    // Signed out, another sign-in, or alerts.view gone: the stream ends; otherwise each alert is judged with
    // the fresh rights (a narrowed grant stops its cameras' alerts at the next check).
    const recheck = context.recheck ? setInterval(async () => {
      const fresh = await context.recheck().catch(() => null);
      if (fresh) { judged = fresh; return; }
      stop();
      res.end();
    }, RECHECK_MS) : null;
    req.on('close', stop);
    return undefined;
  }

  async function setting({ res, params }) {
    const nvr = await isupRecorder(res, params.id);
    if (!nvr) return undefined;
    const s = await alerts.settings.get(nvr.id);
    const { events } = await alerts.status();
    return ok(res, {
      available: events, reason: events ? '' : 'Live alerts are not set up on this server or the remote-site service.',
      enabled: s.enabled, types: s.types, changed: s.changed, backupAt: s.backup?.at ?? null, confirmText: CONFIRM_TEXT,
    });
  }

  async function triggers({ res, params }) {
    const nvr = await isupRecorder(res, params.id);
    if (!nvr) return undefined;
    try {
      return ok(res, { triggers: await alerts.liveAlerts.triggers(alerts.clientFor(nvr)) });
    } catch (err) {
      return sendError(res, err);
    }
  }

  async function change({ req, res, params }) {
    const nvr = await isupRecorder(res, params.id);
    if (!nvr) return undefined;
    const body = await readJson(req);
    if (typeof body?.enabled !== 'boolean') return invalidField(res, 'enabled', 'Say whether alerts are on.');
    try {
      if (!body.enabled) return ok(res, await alerts.liveAlerts.disable(nvr, alerts.clientFor(nvr)));
      if (!(await alerts.status()).events) return fail(res, 409, 'Live alerts are not set up on this server or the remote-site service.', { code: 'NOT_SUPPORTED' });
      const types = validateAlertTypes(body.types);
      if (types.error) return invalidField(res, 'types', types.error);
      if (body.confirm !== true) return fail(res, 409, CONFIRM_TEXT, { code: 'CONFIRM_REQUIRED', warning: CONFIRM_TEXT });
      return ok(res, await alerts.liveAlerts.enable(nvr, alerts.clientFor(nvr), types.value));
    } catch (err) {
      return sendError(res, err);
    }
  }

  async function talk({ res, params }) {
    const nvr = await isupRecorder(res, params.id);
    if (!nvr) return undefined;
    if (!(await alerts.status()).talk) return ok(res, { available: false, reason: 'Talk is not set up on this server or the remote-site service.', channels: [] });
    try {
      const channels = (await alerts.talkChannels(nvr)).filter((c) => c.g711);
      return ok(res, { available: channels.length > 0, reason: channels.length ? '' : 'This recorder has no talk channel this app can use (G.711).', channels });
    } catch (err) {
      return sendError(res, err);
    }
  }

  return [
    { method: 'GET', pattern: /^\/api\/alerts$/, access: { perm: 'alerts.view', resource: ORG, filter: true }, handler: overview },
    { method: 'GET', pattern: /^\/api\/alerts\/stream$/, access: { perm: 'alerts.view', resource: ORG, filter: true }, handler: stream },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/live-alerts$`), access: { perm: 'alerts.view', resource: recorderParam('id') }, handler: setting },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/live-alerts/triggers$`), access: { perm: 'alerts.view', resource: recorderParam('id') }, handler: triggers },
    { method: 'PUT', pattern: new RegExp(`^/api/nvrs/${ID}/live-alerts$`), access: { perm: 'alerts.manage', resource: recorderParam('id') }, handler: change },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/talk$`), access: { perm: 'talk.use', resource: recorderParam('id'), anyCamera: true }, handler: talk },
  ];
}
