/**
 * Pure helpers of the share dialog (spec §3.8, §8.2, §13): which grants reach a resource (its own and
 * the ones it inherits from its recorder, site or the whole organisation), the conditions of a grant
 * in plain words, and the checks on what the form holds before it is sent.
 */
import { scheduleText, MAX_WINDOWS } from './schedule-grid.js';
import { MAX_NETWORKS, isNetwork, networkOf } from './cidr.js';

/**
 * A resource the dialog shares: {type: 'org'|'site'|'recorder'|'camera', id, name} plus, for a recorder,
 * its site ({siteId, siteName}) and, for a camera, its recorder too ({recorderId, recorderName}).
 * @typedef {{ type: string, id: string, name: string, siteId?: string|null, siteName?: string,
 *   recorderId?: string, recorderName?: string, orgId?: string }} ShareResource
 */

const TYPE_WORDS = Object.freeze({ org: 'the whole organisation', site: 'site', recorder: 'recorder', camera: 'camera' });

/** "site Main", "the whole organisation". */
export const resourceWords = (r) => (r.type === 'org' ? TYPE_WORDS.org : `${TYPE_WORDS[r.type] ?? r.type} ${r.name ?? ''}`.trim());

/** The resource and the places above it, nearest first. @param {ShareResource} r */
export function ancestorsOf(r) {
  const up = [{ type: r.type, id: r.id, name: r.name }];
  if (r.type === 'camera' && r.recorderId) up.push({ type: 'recorder', id: r.recorderId, name: r.recorderName });
  if ((r.type === 'camera' || r.type === 'recorder') && r.siteId) up.push({ type: 'site', id: r.siteId, name: r.siteName });
  if (r.type !== 'org') up.push({ type: 'org', id: r.orgId ?? null, name: null });
  return up;
}

/**
 * The grants that reach a resource: its own first, then each inherited one with where it comes from.
 * @param {ShareResource} resource @param {object[]} grants
 * @returns {{ grant: object, from: string|null }[]}
 */
export function accessFor(resource, grants) {
  const places = ancestorsOf(resource);
  const placeOf = (g) => places.findIndex((p) => p.type === g.resource?.type && (p.type === 'org' || p.id === g.resource?.id));
  return grants
    .map((grant) => ({ grant, at: placeOf(grant) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(({ grant, at }) => ({ grant, from: at === 0 ? null : `from ${resourceWords({ ...places[at], name: grant.resource?.name ?? places[at].name })}` }));
}

const day = (iso) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

/** Who a grant is for, in words. */
export function subjectWords(subject = {}) {
  const name = subject.name ?? subject.email ?? 'Someone outside your organisation';
  if (subject.type === 'group') return `${name} (group)`;
  if (subject.type === 'org') return `${subject.name ?? 'Another organisation'} (organisation)`;
  return subject.email && subject.name ? `${subject.name} (${subject.email})` : name;
}

/**
 * The limits of a grant, each in a few words; "Not yet: starts 5 Jan 2027" for one that has not started.
 * @param {object} g a grant @param {number} now
 * @returns {string[]}
 */
export function conditionsText(g, now = Date.now()) {
  const out = [];
  if (g.validFrom && Date.parse(g.validFrom) > now) out.push(`Not yet: starts ${day(g.validFrom)}`);
  else if (g.validFrom) out.push(`From ${day(g.validFrom)}`);
  if (g.validUntil) out.push(Date.parse(g.validUntil) <= now ? `Ended ${day(g.validUntil)}` : `Until ${day(g.validUntil)}`);
  if (g.schedule) out.push(scheduleText(g.schedule));
  if (g.ipAllow?.length) out.push(g.ipAllow.length === 1 ? `Only from ${g.ipAllow[0]}` : `Only from ${g.ipAllow.length} networks`);
  else if (g.ipRestricted) out.push('Only from certain networks'); // which ones is for those who manage shares
  if (g.playbackMaxDays) out.push(`Recordings from the last ${g.playbackMaxDays === 1 ? 'day' : `${g.playbackMaxDays} days`}`);
  return out;
}


/** The address list typed one per line (or with commas), without blanks. */
export const parseIpList = (text) => String(text ?? '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

/** The first entry that is not an address or network, or null. */
export const badIp = (list) => list.find((ip) => !isNetwork(ip)) ?? null;

/** The problem with an address list, or null: an entry the server would refuse, or too many. */
export function ipListProblem(list) {
  const bad = badIp(list);
  if (bad) return `"${bad}" is not an address or network. Use forms like 203.0.113.7 or 203.0.113.0/24.`;
  const hosty = list.find((ip) => networkOf(ip));
  if (hosty) return `"${hosty}" is not a network address. Use the network address, for example ${networkOf(hosty)}.`;
  if (list.length > MAX_NETWORKS) return `Give at most ${MAX_NETWORKS} addresses or networks.`;
  return null;
}

/** datetime-local text in the browser's zone as an ISO time; null when empty or unreadable. */
export function isoFromLocal(text) {
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** An ISO time as datetime-local text in the browser's zone. */
export function localFromIso(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * What is wrong with the conditions before they are sent, or null.
 * @param {{ validFrom: string|null, validUntil: string|null, windows: object[]|null, ipAllow: string[]|null }} v
 * @param {number} now
 */
export function conditionsProblem({ validFrom, validUntil, windows, ipAllow }, now = Date.now()) {
  if (validUntil && Date.parse(validUntil) <= now) return 'The end date has passed. Pick a later one.';
  if (validFrom && validUntil && Date.parse(validUntil) <= Date.parse(validFrom)) return 'The share must end after it starts.';
  if (windows && windows.length === 0) return 'Pick at least one hour in the weekly grid, or untick "Only at set hours".';
  if (windows && windows.length > MAX_WINDOWS) return `That is more than ${MAX_WINDOWS} separate stretches of time. Join some up.`;
  if (ipAllow && ipAllow.length === 0) return 'Add at least one address or network, or untick "Only from certain networks".';
  return ipAllow ? ipListProblem(ipAllow) : null;
}
