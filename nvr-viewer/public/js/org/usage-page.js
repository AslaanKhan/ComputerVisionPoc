/**
 * Usage (#/settings/usage, spec §13 "usage against limits"): the organisation's plan, how much of each
 * limit it uses, and the features it doesn't have, each with the reason in plain words ("Not in your
 * plan", "Switched off for now", "Not included by your integrator"). The limits come from the capability
 * document, the counts from GET /api/orgs/:org/usage; nothing here changes anything.
 */
import { el } from '../dom.js';
import { planName } from './org-switcher.js';

/** Plain words for a feature's reason code (spec §8.5 featureWhyOff). */
export const WHY_OFF = Object.freeze({
  NOT_IN_PLAN: 'Not in your plan',
  FEATURE_DISABLED_PLATFORM: 'Switched off for now by the service',
  PARENT_CEILING: 'Not included by your integrator',
});

const UNIT = { gb: ' GB', minutes: ' min', days: ' days' };

/** "3 of 25", "3 (no limit)", "25" when the use isn't counted. */
export function limitLine(limit, unit) {
  const suffix = UNIT[unit] ?? '';
  if (limit.max === null) return Number.isFinite(limit.used) ? `${limit.used}${suffix} used, no limit` : 'No limit';
  return Number.isFinite(limit.used) ? `${limit.used}${suffix} of ${limit.max}${suffix}` : `Up to ${limit.max}${suffix}`;
}

/**
 * The features that are off, grouped by reason, with their names.
 * @param {object} doc the capability document @param {Map<string, object>} byKey
 * @returns {{ reason: string, names: string[] }[]}
 */
export function featuresOff(doc, byKey) {
  const groups = new Map();
  Object.entries(doc?.features ?? {}).filter(([, on]) => on === false).forEach(([key]) => {
    const feature = byKey.get(key);
    if (!feature || feature.kind === 'limit') return;
    const reason = WHY_OFF[doc.featureWhyOff?.[key]] ?? WHY_OFF.NOT_IN_PLAN;
    groups.set(reason, [...(groups.get(reason) ?? []), feature.name]);
  });
  return [...groups].map(([reason, names]) => ({ reason, names }));
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object }} deps
 */
export function createUsagePage(root, { api, caps }) {
  let byKey = null;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page org-usage' }, children));

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading…' })]);
    try {
      if (!byKey) byKey = new Map((await api.featureCatalogue()).map((f) => [f.key, f]));
      const doc = caps.current();
      let used = {};
      let note = '';
      try {
        used = await api.usage(doc?.org?.id);
      } catch {
        note = 'How much you use couldn\'t be read just now. These are your limits.';
      }
      render(doc, used, note);
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  function limitRow([key, limit]) {
    const f = byKey.get(key);
    const max = limit.max;
    const meter = max && Number.isFinite(limit.used)
      ? el('meter', { className: 'org-meter', attrs: { min: '0', max: String(max), value: String(Math.min(limit.used, max)), high: String(max * 0.8), optimum: '0', 'aria-label': `${f?.name ?? key} used` } })
      : null;
    return el('li', { className: 'org-limit' }, [
      el('span', { className: 'org-limit-name', text: f?.name ?? key }),
      el('span', { className: 'org-limit-value', text: limitLine(limit, f?.unit) }),
      meter,
    ]);
  }

  function render(doc, used, note) {
    const limits = Object.entries(doc?.limits ?? {})
      .map(([key, limit]) => [key, Number.isFinite(used[key]) ? { ...limit, used: used[key] } : limit]);
    const off = featuresOff(doc, byKey);
    page([
      el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-usage-title' } }, [
        el('div', { className: 'home-block-head' }, [el('h2', { text: 'Usage', attrs: { id: 'org-usage-title' } })]),
        el('p', { className: 'muted', text: doc?.org?.plan ? `${doc.org.name} is on the ${planName(doc.org.plan)} plan.` : '' }),
        note ? el('p', { className: 'auth-message error', text: note }) : null,
        limits.length ? el('ul', { className: 'org-limits' }, limits.map(limitRow)) : el('p', { className: 'muted', text: 'Your plan sets no limits.' }),
      ]),
      off.length ? el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-off-title' } }, [
        el('div', { className: 'home-block-head' }, [el('h2', { text: 'Features you don\'t have', attrs: { id: 'org-off-title' } })]),
        ...off.map((g) => el('div', { className: 'org-off-group' }, [
          el('h3', { className: 'org-perm-why', text: g.reason }),
          el('p', { text: g.names.join(', ') }),
        ])),
      ]) : null,
    ]);
  }

  return Object.freeze({ enter });
}
