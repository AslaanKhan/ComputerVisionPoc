/**
 * Words and shapes for the account page, without any page: the browser a session came from,
 * when it was last used, the TOTP secret in readable groups. Pure, for tests.
 */

/** "JBSW Y3DP EHPK 3PXP" for typing into an app by hand. @param {string} secret */
export const formatSecret = (secret) => String(secret ?? '').replace(/\s+/g, '').match(/.{1,4}/g)?.join(' ') ?? '';

const BROWSERS = Object.freeze([
  [/Edg\//, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari'],
]);
const SYSTEMS = Object.freeze([
  [/iPhone|iPad/, 'iPhone or iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS X|Macintosh/, 'Mac'], [/Linux/, 'Linux'],
]);
const firstMatch = (list, text) => list.find(([re]) => re.test(text))?.[1] ?? '';

/** "Chrome on Windows", from a User-Agent. @param {string} userAgent */
export function describeDevice(userAgent) {
  const ua = String(userAgent ?? '');
  if (/^NVR-Viewer-Desktop\//.test(ua)) return 'NVR Viewer app on Windows';
  const browser = firstMatch(BROWSERS, ua);
  const system = firstMatch(SYSTEMS, ua);
  if (browser && system) return `${browser} on ${system}`;
  return browser || system || 'Unknown browser';
}

/**
 * "Just now", "5 minutes ago", "3 hours ago", "2 days ago", or the date.
 * @param {string|number|null|undefined} when @param {number} [now]
 */
export function lastSeenText(when, now = Date.now()) {
  const at = typeof when === 'number' ? when : Date.parse(String(when ?? ''));
  if (!Number.isFinite(at)) return '';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 2) return 'Just now';
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return days === 1 ? 'Yesterday' : `${days} days ago`;
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Sessions as rows: this device first, then the most recently used.
 * @param {unknown} answer  GET /api/me/sessions: { items } (or a bare list)
 * @param {number} [now]
 * @returns {{ id: string, device: string, where: string, seen: string, current: boolean }[]}
 */
export function sessionRows(answer, now = Date.now()) {
  const list = Array.isArray(answer) ? answer : Array.isArray(answer?.items) ? answer.items : [];
  return [...list]
    .sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)) || String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)))
    .map((s) => ({
      id: String(s.id),
      device: describeDevice(s.userAgent ?? s.browser),
      where: s.ip ? String(s.ip) : '',
      seen: s.current ? 'This device' : lastSeenText(s.lastSeenAt, now),
      current: Boolean(s.current),
    }));
}

/** The list in a { items } answer or a bare list. @param {unknown} answer @returns {any[]} */
export const itemsOf = (answer) => (Array.isArray(answer) ? answer : Array.isArray(answer?.items) ? answer.items : []);

/** Recovery codes as a text file's contents. @param {string[]} codes @param {string} [email] */
export function recoveryCodesText(codes, email = '') {
  return [
    `NVR Viewer recovery codes${email ? ` for ${email}` : ''}`,
    'Each code signs you in once if you can\'t use your authenticator app. Keep them somewhere safe.',
    '',
    ...codes,
    '',
  ].join('\n');
}

/** A person's initials for the account button: "Ana Khan" -> "AK", "ana@x.com" -> "A". @param {object|null} user */
export function initialsOf(user) {
  const name = String(user?.displayName ?? '').trim();
  if (name) return name.split(/\s+/).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase();
  return ([...String(user?.email ?? '?')][0] ?? '?').toUpperCase();
}
