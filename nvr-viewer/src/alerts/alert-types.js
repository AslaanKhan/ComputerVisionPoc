// The kinds of live alert an admin can choose per recorder, how the ISUP gateway names them in
// its events, and which of the recorder's event triggers (GET /ISAPI/Event/triggers, by
// <eventType>) report them to the surveillance centre.

export const ALERT_TYPES = Object.freeze([
  { key: 'motion', label: 'Motion', events: ['motion'], triggers: ['vmd'] },
  { key: 'videoLoss', label: 'Video loss', events: ['videoLoss'], triggers: ['videoloss'] },
  { key: 'tamper', label: 'Camera covered', events: ['tamper'], triggers: ['tamperdetection', 'shelteralarm'] },
  { key: 'lineCrossing', label: 'Line crossing', events: ['lineCrossing'], triggers: ['linedetection'] },
  { key: 'intrusion', label: 'Intrusion', events: ['intrusion'], triggers: ['fielddetection'] },
  { key: 'disk', label: 'Disk full or disk error', events: ['hddFull', 'hddError'], triggers: ['diskfull', 'diskerror'] },
].map(Object.freeze));

export const ALERT_KEYS = Object.freeze(ALERT_TYPES.map((t) => t.key));

/** The alert kind of a gateway event type, or null. @param {string} type */
export const alertKeyOfEvent = (type) => ALERT_TYPES.find((t) => t.events.includes(type))?.key ?? null;

/** The alert kind a trigger's <eventType> reports, or null. @param {string} eventType */
export const alertKeyOfTrigger = (eventType) => ALERT_TYPES.find((t) => t.triggers.includes(String(eventType).toLowerCase()))?.key ?? null;

/** @param {string} key */
export const alertLabel = (key) => ALERT_TYPES.find((t) => t.key === key)?.label ?? key;

/**
 * A choice of kinds from the browser. @param {unknown} types
 * @returns {{ value: string[] }|{ error: string }}
 */
export function validateAlertTypes(types) {
  if (!Array.isArray(types) || !types.length) return { error: 'Choose at least one kind of alert.' };
  const unknown = types.filter((t) => !ALERT_KEYS.includes(t));
  if (unknown.length) return { error: `Unknown kind of alert: ${unknown.join(', ')}.` };
  return { value: [...new Set(types)] };
}
