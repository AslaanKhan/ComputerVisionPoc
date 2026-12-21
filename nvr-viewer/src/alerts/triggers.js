// A Hikvision recorder's event triggers (GET /ISAPI/Event/triggers): which ones notify the
// surveillance centre, and the one change Live alerts makes: adding the centre notification to a
// trigger's document, exactly as the ISUP gateway README gives it, with everything else kept as
// the recorder sent it.
import { parseXml, text, toArray } from '../isapi/parsers.js';
import { alertKeyOfTrigger } from './alert-types.js';

export const CENTER_NOTIFICATION = '<EventTriggerNotification><id>center</id><notificationMethod>center</notificationMethod>'
  + '<notificationRecurrence>beginning</notificationRecurrence></EventTriggerNotification>';
export const TRIGGERS_PATH = '/ISAPI/Event/triggers';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The path of one trigger, refusing ids that are not plain names. @param {string} id */
export function triggerPath(id) {
  if (!ID_RE.test(id)) throw new Error(`Unexpected trigger id "${id}"`);
  return `${TRIGGERS_PATH}/${id}`;
}

const notifies = (trigger) => toArray(trigger?.EventTriggerNotificationList?.EventTriggerNotification)
  .some((n) => text(n?.notificationMethod).trim().toLowerCase() === 'center');

/**
 * Every trigger with the alert kind it reports and whether it already notifies the centre.
 * @param {string|Buffer} xml @returns {{ id: string, eventType: string, kind: string|null, channel: number|null, center: boolean }[]}
 */
export function parseTriggerList(xml) {
  const root = parseXml(xml)?.EventTriggerList ?? {};
  return toArray(root.EventTrigger).map((t) => {
    const eventType = text(t?.eventType).trim();
    const channel = Number(text(t?.dynVideoInputChannelID || t?.videoInputChannelID).trim());
    return Object.freeze({
      id: text(t?.id).trim(), eventType, kind: alertKeyOfTrigger(eventType),
      channel: Number.isInteger(channel) && channel > 0 ? channel : null, center: notifies(t),
    });
  }).filter((t) => ID_RE.test(t.id));
}

/** Whether one trigger's document (GET /ISAPI/Event/triggers/<id>) notifies the centre. */
export function hasCenter(xml) {
  try {
    return notifies(parseXml(xml)?.EventTrigger);
  } catch {
    return false;
  }
}

/**
 * The trigger document with the centre notification added (unchanged text elsewhere).
 * @param {string} xml @returns {string}
 */
export function withCenter(xml) {
  const doc = String(xml);
  const selfClosing = /<EventTriggerNotificationList(\s[^>]*)?\/>/;
  if (selfClosing.test(doc)) return doc.replace(selfClosing, (m, attrs = '') => `<EventTriggerNotificationList${attrs}>${CENTER_NOTIFICATION}</EventTriggerNotificationList>`);
  const close = doc.indexOf('</EventTriggerNotificationList>');
  if (close >= 0) return doc.slice(0, close) + CENTER_NOTIFICATION + doc.slice(close);
  const end = doc.lastIndexOf('</EventTrigger>');
  if (end < 0) throw new Error('Not an EventTrigger document');
  return `${doc.slice(0, end)}<EventTriggerNotificationList>${CENTER_NOTIFICATION}</EventTriggerNotificationList>${doc.slice(end)}`;
}

const NOTIFICATION_RE = /<EventTriggerNotification(?:\s[^>]*)?>[\s\S]*?<\/EventTriggerNotification>/g;
const CENTER_METHOD_RE = /<notificationMethod>\s*center\s*<\/notificationMethod>/i;

/**
 * The trigger document with every centre notification taken out (everything else as it is).
 * Used when a trigger was changed on the recorder after Live alerts changed it: only what Live
 * alerts added is removed. @param {string} xml @returns {string}
 */
export function withoutCenter(xml) {
  return String(xml).replace(NOTIFICATION_RE, (entry) => (CENTER_METHOD_RE.test(entry) ? '' : entry));
}

/** Whether two trigger documents say the same (the XML prolog and layout whitespace ignored). */
export function sameDoc(a, b) {
  const canonical = (xml) => {
    try {
      const { '?xml': _prolog, ...doc } = parseXml(xml) ?? {};
      return JSON.stringify(doc);
    } catch {
      return `raw:${String(xml)}`;
    }
  };
  return canonical(a) === canonical(b);
}
