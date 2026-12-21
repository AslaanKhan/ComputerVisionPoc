// Fakes for the Live alerts tests: a recorder's event triggers in memory, as reached through the
// ISUP gateway's ISAPI tunnel. Nothing here reaches a real recorder or gateway.
import { CENTER_NOTIFICATION } from '../../src/alerts/triggers.js';
import { IsapiError } from '../../src/isapi/client.js';

export const NS = 'xmlns="http://www.hikvision.com/ver20/XMLSchema"';
export const trigger = (id, type, ch, notes) => `<EventTrigger ${NS}><id>${id}</id><eventType>${type}</eventType><videoInputChannelID>${ch}</videoInputChannelID>${notes}</EventTrigger>`;
export const EMAIL = '<EventTriggerNotificationList><EventTriggerNotification><id>email</id><notificationMethod>email</notificationMethod></EventTriggerNotification></EventTriggerNotificationList>';
export const CENTER = `<EventTriggerNotificationList>${CENTER_NOTIFICATION}</EventTriggerNotificationList>`;

/**
 * A recorder's trigger documents in memory, as reached through the gateway's ISAPI tunnel.
 * `ignore`: triggers whose PUT is answered but not kept; `hooks.put(id)` / `hooks.get(path)` may
 * return 'lost' (PUT kept, answer lost) or throw to break the link.
 */
export function fakeTriggers({ ignore = new Set(), hooks = {} } = {}) {
  const docs = new Map([
    ['VMD-1', trigger('VMD-1', 'VMD', 1, EMAIL)],
    ['VMD-2', trigger('VMD-2', 'VMD', 2, '<EventTriggerNotificationList/>')],
    ['videoloss-1', trigger('videoloss-1', 'videoloss', 1, CENTER)],
    ['diskfull', trigger('diskfull', 'diskfull', '', '')],
  ]);
  const calls = [];
  const state = { serial: 'J13218363' };
  const list = () => `<?xml version="1.0" encoding="UTF-8"?><EventTriggerList ${NS}>${[...docs.values()].map((d) => d.replace(` ${NS}`, '')).join('')}</EventTriggerList>`;
  const client = {
    get: async (p) => {
      calls.push(['GET', p]);
      hooks.get?.(p);
      if (p === '/ISAPI/System/deviceInfo') return { status: 200, body: `<DeviceInfo ${NS}><serialNumber>${state.serial}</serialNumber></DeviceInfo>` };
      if (p === '/ISAPI/Event/triggers') return { status: 200, body: list() };
      return { status: 200, body: docs.get(p.split('/').pop()) };
    },
    put: async (p, xml) => {
      calls.push(['PUT', p, xml]);
      const id = p.split('/').pop();
      if (!ignore.has(id)) docs.set(id, xml);
      if (hooks.put?.(id) === 'lost') throw new IsapiError('UNREACHABLE', 'The answer was lost.');
      return { status: 200, body: '<ResponseStatus><statusCode>1</statusCode></ResponseStatus>' };
    },
  };
  return { client, docs, calls, state };
}
