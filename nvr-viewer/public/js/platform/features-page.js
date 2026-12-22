/**
 * Platform console › Plans and features (spec §6.5, §11.7, §13): the catalogue by category, a column
 * per plan (a switch, or a number for a limit), and the kill switch of each feature. Every change says
 * first what else changes with it ("Turning this on also turns on Saved views") and asks for the click
 * again; a plan change reaches every organisation on that plan at once. Platform-only features can be
 * on only in the Internal plan.
 */
import { el } from '../dom.js';
import { messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog } from '../org/org-dialog.js';
import {
  CATEGORY_NAMES, alsoChanges, catalogueMap, effectSentence, featureErrorMessage, limitText, listWords, nameOf, needsSentence, reachable,
} from './feature-effects.js';
import { LONG_REASON_MAX, limitChoice, reasonField, readReason } from './feature-fields.js';
import { saveWithConfirm } from './confirm-changes.js';

const INTERNAL = 'internal';

/** Can this plan have the feature on at all? */
const planMayHave = (feature, planKey) => !feature.platformOnly || planKey === INTERNAL;

function switchCell({ id, label, checked, disabled, onToggle }) {
  const input = el('input', { className: 'diag-switch-input', attrs: { type: 'checkbox', role: 'switch', id, 'aria-label': label } });
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener('change', () => {
    const wanted = input.checked;
    input.checked = !wanted; // stays as saved until the change is confirmed and saved
    onToggle(wanted);
  });
  return el('label', { className: 'diag-switch plat-cell-switch', attrs: { for: id, title: label } }, [
    input, el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }),
  ]);
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./platform-api.js').createPlatformApi>, caps: object }} deps
 */
export function createFeaturesPage(root, { api, caps }) {
  const message = messageLine();
  let data = { features: [], plans: [], killSwitches: [] };
  let byKey = new Map();
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page plat-page' }, children));
  const canEdit = () => caps.can('platform.features.manage');
  const canKill = () => caps.can('platform.killSwitch');
  const killed = (key) => data.killSwitches.some((s) => s.featureKey === key && s.enabled === false);
  const planValue = (plan, key) => plan.values?.[key] ?? { enabled: false, limit: null };

  async function load() {
    data = await api.features();
    byKey = catalogueMap(data.features ?? []);
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading features…' })]);
    try {
      await load();
      render();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  async function refresh(note) {
    try {
      await load();
      render();
      if (note) message.info(note);
    } catch (err) {
      message.error(err.message);
    }
  }

  function planCell(feature, plan) {
    const value = planValue(plan, feature.key);
    if (feature.kind === 'limit') {
      const text = value.enabled === false ? 'Off' : limitText(value.limit, feature.unit);
      if (!canEdit()) return el('td', { text });
      return el('td', {}, [el('button', {
        className: 'btn btn-sm btn-quiet plat-limit', text, attrs: { type: 'button', 'aria-label': `${feature.name} in ${plan.name}: ${text}. Change` },
        on: { click: () => editPlanLimit(feature, plan) },
      })]);
    }
    const allowed = planMayHave(feature, plan.key);
    return el('td', { className: allowed ? '' : 'plat-cell-na' }, [switchCell({
      id: uniqueId('plat-sw'), label: `${feature.name} in the ${plan.name} plan`, checked: value.enabled === true,
      disabled: !canEdit() || !allowed, onToggle: (on) => togglePlan(feature, plan, on),
    })]);
  }

  function killCell(feature) {
    if (feature.kind !== 'switch') return el('td', { text: '' });
    const off = killed(feature.key);
    const state = off ? el('span', { className: 'org-chip plat-killed', text: 'Off for everyone' }) : null;
    const button = canKill() ? el('button', {
      className: `btn btn-sm ${off ? '' : 'btn-quiet'}`.trim(), text: off ? 'Turn back on…' : 'Switch off…',
      attrs: { type: 'button', 'aria-label': `${off ? 'Turn back on' : 'Switch off'} ${feature.name} for everyone` },
      on: { click: () => setKill(feature, off) },
    }) : null;
    return el('td', { className: 'plat-kill' }, [state, button]);
  }

  function featureRow(feature) {
    const needs = needsSentence(byKey, feature.key);
    return el('tr', {}, [
      el('th', { attrs: { scope: 'row' } }, [el('div', { className: 'org-who' }, [
        el('span', { text: feature.name }),
        el('span', { className: 'muted org-perm-key', text: feature.key }),
        needs ? el('span', { className: 'muted plat-needs', text: needs }) : null,
        feature.platformOnly ? el('span', { className: 'plat-needs plat-warn', text: 'Platform only' }) : null,
      ])]),
      ...data.plans.map((p) => planCell(feature, p)),
      killCell(feature),
    ]);
  }

  function categoryTable(category) {
    const rows = data.features.filter((f) => f.category === category);
    return el('div', { className: 'org-table-wrap plat-matrix-wrap' }, [el('table', { className: 'org-table plat-matrix' }, [
      el('caption', { text: CATEGORY_NAMES[category] ?? category }),
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'Feature', attrs: { scope: 'col' } }),
        ...data.plans.map((p) => el('th', { text: p.name, attrs: { scope: 'col' } })),
        el('th', { text: 'Kill switch', attrs: { scope: 'col' } }),
      ])]),
      el('tbody', {}, rows.map(featureRow)),
    ])]);
  }

  function render() {
    const categories = [...new Set(data.features.map((f) => f.category))];
    page([el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'plat-features-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'Plans and features', attrs: { id: 'plat-features-title' } })]),
      el('p', { className: 'muted', text: 'A change to a plan reaches every organisation on it at once. Switches that depend on each other change together; you see which before saving. A kill switch turns a feature off for everyone, whatever their plan.' }),
      message.node,
      ...categories.map(categoryTable),
    ])]);
  }

  async function togglePlan(feature, plan, on) {
    const changes = alsoChanges(byKey, (k) => planValue(plan, k).enabled === true, feature.key, on);
    const blocked = on ? [feature.key, ...reachable(byKey, feature.key, 'requires')].find((k) => !planMayHave(byKey.get(k), plan.key)) : null;
    if (blocked) {
      message.error(`${feature.name} needs ${nameOf(byKey, blocked)}, which is only for the platform organisation.`);
      return;
    }
    const effect = effectSentence(byKey, changes, on);
    const answer = await formDialog({
      title: `${on ? 'Turn on' : 'Turn off'} ${feature.name} in the ${plan.name} plan?`,
      intro: [effect || 'Nothing else changes with it.', `Every organisation on the ${plan.name} plan gets this at once, unless it has its own override.`].join(' '),
      fields: [], submitLabel: on ? 'Turn on' : 'Turn off', busyText: 'Saving…', danger: !on,
      submit: () => saveWithConfirm({ byKey, shown: changes, send: (confirm) => api.setPlanSwitch(plan.key, feature.key, { on, ...(confirm ? { confirm } : {}) }) })
        .catch((err) => { throw new Error(featureErrorMessage(byKey, feature.key, err), { cause: err }); }),
    });
    if (!answer) return;
    const also = (answer.changes ?? []).map((c) => nameOf(byKey, c.key));
    await refresh(`${feature.name} is ${on ? 'on' : 'off'} in the ${plan.name} plan${also.length ? `, with ${listWords(also)}` : ''}.`);
  }

  async function editPlanLimit(feature, plan) {
    const fields = limitChoice(feature, planValue(plan, feature.key));
    const answer = await formDialog({
      title: `${feature.name} in the ${plan.name} plan`,
      intro: `Every organisation on the ${plan.name} plan gets this at once, unless it has its own override. Lowering a limit or turning it off never deletes anything.`,
      fields: fields.nodes, submitLabel: 'Save', busyText: 'Saving…',
      // Off is the switch itself off ({on:false}); a number or No limit turns it on with that value.
      submit: () => api.setPlanSwitch(plan.key, feature.key, fields.isOff() ? { on: false } : { limit: fields.value() })
        .catch((err) => { throw new Error(featureErrorMessage(byKey, feature.key, err), { cause: err }); }),
    });
    if (!answer) return;
    const now = fields.isOff() ? 'Off' : limitText(fields.value(), feature.unit);
    await refresh(`${feature.name} in the ${plan.name} plan is now ${now}.`);
  }

  async function setKill(feature, isOff) {
    const enabled = isOff; // turning back on when it is off
    const dependents = reachable(byKey, feature.key, 'requiredBy');
    const reason = reasonField(LONG_REASON_MAX);
    const effect = !enabled && dependents.length ? ` ${effectSentence(byKey, dependents, false)}` : '';
    const answer = await formDialog({
      title: enabled ? `Turn ${feature.name} back on?` : `Switch off ${feature.name} for everyone?`,
      intro: enabled
        ? 'Organisations whose plan or override has it get it back at once.'
        : `Every organisation loses it at once, whatever its plan.${effect} You'll be asked to confirm it's you.`,
      fields: [reason.node], danger: !enabled,
      submitLabel: enabled ? 'Turn back on' : 'Switch off', busyText: 'Saving…',
      submit: () => api.setKillSwitch(feature.key, { enabled, reason: readReason(reason) })
        .catch((err) => { throw new Error(featureErrorMessage(byKey, feature.key, err), { cause: err }); }),
    });
    if (answer) await refresh(enabled ? `${feature.name} is back on.` : `${feature.name} is off for everyone.`);
  }

  return Object.freeze({ enter });
}
