// Live alerts and two-way talk for Hikvision recorders at other sites, through the ISUP gateway.
// Both are off unless configured: alerts with NVR_APP_ISUP_EVENTS=1 (and a gateway whose /health
// says events), talk with NVR_APP_ISUP_GATEWAY_WS_URL (and a gateway whose /health says talk).
// Per recorder, alerts stay off until an admin turns them on (live-alerts.js).
import { createAlertHub } from './alert-hub.js';
import { createLiveAlertsJson } from '../repos/index.js';
import { createEventFeed } from './event-feed.js';
import { createLiveAlerts } from './live-alerts.js';
import { createTalkProxy } from './talk-proxy.js';

/**
 * @param {{ store: { list: Function, get: Function }, isup: object, isIsup: (nvr: object) => boolean,
 *   settings?: { get: Function, set: Function, remove: Function, enabled: Function, enabledAcrossOrgs?: Function }|null,
 *   settingsFile?: string, eventsOn: boolean, wsUrl: string, token: string, logger?: object,
 *   feedFactory?: typeof createEventFeed }} deps
 *   settings: the live-alert repository (Postgres: request-bound, with the root's enabledAcrossOrgs for
 *   the hub, which has no request); without it the JSON file at settingsFile is opened (JSON mode)
 */
export async function createAlerts({
  store, isup, isIsup, settings: given = null, settingsFile, eventsOn, wsUrl, token, logger = null, feedFactory = createEventFeed,
}) {
  const settings = given ?? await createLiveAlertsJson(settingsFile);
  // The hub matches gateway events with no request: every org's switched-on alerts where there are orgs.
  const enabled = typeof settings.enabledAcrossOrgs === 'function' ? () => settings.enabledAcrossOrgs() : () => settings.enabled();
  const hub = createAlertHub({ recorders: () => store.list(), enabled, isIsup, logger });
  const access = eventsOn ? isup.eventsAccess?.() : null;
  const feed = access ? feedFactory({ url: access.url, token: access.token, onEvent: hub.push, logger }) : null;
  const liveAlerts = createLiveAlerts({ settings });
  const talkOn = Boolean(wsUrl && isup.enabled);
  const talk = talkOn ? createTalkProxy({ wsUrl, token, findRecorder: (id) => store.get(id), canTalk: isIsup, logger }) : null;

  return Object.freeze({
    hub,
    settings,
    liveAlerts,
    talk,
    isIsup,
    clientFor: (nvr) => isup.clientFor(nvr.registrationId),
    talkChannels: (nvr) => isup.talkChannels(nvr.registrationId),
    /** What is on: configured here and offered by the gateway now. */
    async status() {
      const offered = isup.enabled ? await isup.features() : { events: false, talk: false };
      return Object.freeze({ events: Boolean(feed) && offered.events, talk: talkOn && offered.talk, feedConnected: feed?.isConnected() ?? false });
    },
    start: () => feed?.start(),
    stop: () => feed?.stop(),
    /** Whether this recorder's triggers are still changed by Live alerts (to be put back first). */
    hasChanges: (nvrId) => liveAlerts.hasChanges(nvrId),
    /** Drops everything kept for a removed recorder, or one that is now another device. */
    forget: async (nvrId) => { hub.forget(nvrId); await settings.remove(nvrId); },
  });
}
