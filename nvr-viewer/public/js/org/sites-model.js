/**
 * Plain-words helpers of the Sites page: which recorders a site holds, what a site's line says, and
 * the refusals of the site routes (spec §12.2, §12.9).
 */

/** @typedef {{ id: string, name: string, timezone: string, address?: string|null, recorderCount?: number }} Site */
/** @typedef {{ id: string, name?: string, siteId?: string }} Recorder */

/**
 * Recorders by site id; recorders whose site isn't listed (or not given) go under ''.
 * @param {Site[]} sites @param {Recorder[]} recorders
 * @returns {Map<string, Recorder[]>}
 */
export function recordersBySite(sites, recorders) {
  const known = new Set(sites.map((s) => s.id));
  const groups = new Map([...sites.map((s) => [s.id, []]), ['', []]]);
  recorders.forEach((r) => {
    const key = r.siteId && known.has(r.siteId) ? r.siteId : '';
    groups.set(key, [...groups.get(key), r]);
  });
  return groups;
}

/** "3 recorders", "1 recorder", "No recorders". @param {number} n */
export const recorderCount = (n) => (n === 0 ? 'No recorders' : `${n} ${n === 1 ? 'recorder' : 'recorders'}`);

/** A site's second line: time zone, address, recorders. @param {Site} site @param {number} count */
export function siteLine(site, count) {
  return [site.timezone?.replace(/_/g, ' '), site.address, recorderCount(count)].filter(Boolean).join(' · ');
}

/**
 * What changed in the edit form, for PATCH (an emptied address clears it: null).
 * @param {Site} before @param {{ name: string, timezone: string, address: string }} after
 * @returns {Partial<{ name: string, timezone: string, address: string|null }>}
 */
export function siteChanges(before, after) {
  const address = after.address || null;
  return {
    ...(after.name !== before.name ? { name: after.name } : {}),
    ...(after.timezone !== before.timezone ? { timezone: after.timezone } : {}),
    ...(address !== (before.address ?? null) ? { address } : {}),
  };
}

/** Plain words for the site routes' refusals. @param {Error & { code?: string, details?: any }} err */
export function siteErrorMessage(err) {
  if (err?.code === 'SITE_NOT_EMPTY') {
    const n = Number(err.details?.recorders) || 0;
    return n ? `This site still holds ${recorderCount(n).toLowerCase()}. Move ${n === 1 ? 'it' : 'them'} to another site first.` : 'Move the recorders in this site to another site first.';
  }
  if (err?.code === 'NAME_TAKEN') return 'Another site already has that name.';
  return err?.message || 'That didn\'t work. Try again.';
}
