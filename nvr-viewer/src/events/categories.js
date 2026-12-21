// What kind of thing a recorder's log entry is, the same for every brand, and the filters the
// events page offers. Both recorders name their entries freely ("Alarm/motionStart",
// "Motion Detection", "Over Temperature"), so the kind is read from the name with a few rules.

/** Every kind an event can be. */
export const EVENT_CATEGORIES = Object.freeze([
  'motion', 'alarm', 'smart', 'video-loss', 'network', 'disk', 'temperature', 'system', 'login', 'config', 'other',
]);

/** Rules tried in order on the entry's name; the first match wins. */
const RULES = Object.freeze([
  [/temperature|overheat|\bfan\b/i, 'temperature'],
  [/video ?lo(ss|st)|signal ?lo(ss|st)/i, 'video-loss'],
  [/motion|\bvmd\b/i, 'motion'],
  [/hdd|disk|storage|^hd|hdfull|hderror|nohd|record(ing)? ?exception/i, 'disk'],
  [/log ?in|log ?out|logged|illegal ?(access|login)|brute|password|\buser\b/i, 'login'],
  [/config|parameter|setting/i, 'config'],
  [/line ?(cross|detection)|intrusion|region|face|vca|smart|tamper|shelter|defocus|scene|loiter|ivs|people|vehicle/i, 'smart'],
  [/alarm/i, 'alarm'],
  [/ipc|network|net ?broken|ip ?conflict|offline|disconnect|remote ?info|online/i, 'network'],
  [/reboot|shut ?down|power|start ?up|boot|upgrade|restart/i, 'system'],
]);

/**
 * @param {unknown} name  e.g. "motionStart", "Over Temperature"
 * @returns {string} one of EVENT_CATEGORIES
 */
export function categoryOf(name) {
  const value = String(name ?? '').trim();
  if (!value) return 'other';
  const rule = RULES.find(([re]) => re.test(value));
  return rule ? rule[1] : 'other';
}

/**
 * The filters of the events page. `hkLogTypes`: which of Hikvision's log major types are asked
 * for (its "Operation" log holds every remote request, this app's too, so it is asked for only
 * for logins and setting changes).
 */
export const EVENT_FILTERS = Object.freeze({
  all: Object.freeze({
    label: 'All events',
    categories: Object.freeze(['motion', 'alarm', 'smart', 'video-loss', 'network', 'disk', 'temperature', 'system', 'other']),
    hkLogTypes: Object.freeze(['Alarm', 'Exception']),
  }),
  motion: Object.freeze({ label: 'Motion', categories: Object.freeze(['motion']), hkLogTypes: Object.freeze(['Alarm']) }),
  alarm: Object.freeze({ label: 'Alarms and smart events', categories: Object.freeze(['alarm', 'smart']), hkLogTypes: Object.freeze(['Alarm']) }),
  problems: Object.freeze({ label: 'Camera and network problems', categories: Object.freeze(['video-loss', 'network']), hkLogTypes: Object.freeze(['Exception']) }),
  recorder: Object.freeze({
    label: 'Disk, temperature and recorder', categories: Object.freeze(['disk', 'temperature', 'system']), hkLogTypes: Object.freeze(['Exception', 'Information']),
  }),
  access: Object.freeze({ label: 'Logins and setting changes', categories: Object.freeze(['login', 'config']), hkLogTypes: Object.freeze(['Operation']) }),
});

/** @param {string} filter @returns {boolean} */
export const isEventFilter = (filter) => Object.hasOwn(EVENT_FILTERS, filter);

/**
 * "motionStart" -> "Motion start", "videoLoss" -> "Video loss"; plain words stay as they are.
 * @param {unknown} name @returns {string}
 */
export function humanize(name) {
  const spaced = String(name ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  if (!spaced) return '';
  const words = spaced.toLowerCase();
  return words[0].toUpperCase() + words.slice(1);
}
