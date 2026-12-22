/**
 * Which orgs a staff member covers (spec §11.7): ticked orgs, and for an integrator, whether its
 * customers are covered too (includeChildren, per org). The list is every org, paged in full before
 * the form opens (platform-api allOrgs), so saving never drops an org that was simply not loaded; an
 * org the person covers that is not in the list any more is kept as it was.
 * Ticking "and its customers" ticks the org itself; unticking the org unticks its customers.
 */
import { checklist } from '../org/checklist.js';

/**
 * The orgs that can be picked, with a hint for customers. Pure, for tests.
 * @param {{ id: string, name: string, kind?: string, parentOrgId?: string|null }[]} orgs
 */
export function scopeChoices(orgs) {
  const names = new Map(orgs.map((o) => [o.id, o.name]));
  const pickable = orgs.filter((o) => o.kind !== 'platform');
  return {
    orgs: pickable.map((o) => ({ value: o.id, label: o.name, ...(o.parentOrgId ? { hint: `Customer of ${names.get(o.parentOrgId) ?? 'another org'}` } : {}) })),
    integrators: pickable.filter((o) => o.kind === 'integrator').map((o) => ({ value: o.id, label: o.name })),
  };
}

/**
 * The entries to send. Pure, for tests.
 * @param {string[]} ticked @param {string[]} withCustomers
 * @param {{ orgId: string, includeChildren?: boolean }[]} current @param {Set<string>} known the ids listed
 */
export function scopeEntries(ticked, withCustomers, current, known) {
  const kept = current.filter((o) => !known.has(o.orgId)).map((o) => ({ orgId: o.orgId, includeChildren: o.includeChildren === true }));
  const chosen = new Set([...ticked, ...withCustomers]);
  return [...[...chosen].map((orgId) => ({ orgId, includeChildren: withCustomers.includes(orgId) })), ...kept];
}

/**
 * @param {{ orgs: object[], current?: { orgId: string, includeChildren?: boolean }[] }} input
 * @returns {{ nodes: HTMLElement[], entries: () => { orgId: string, includeChildren: boolean }[] }}
 */
export function scopePicker({ orgs, current = [] }) {
  const choices = scopeChoices(orgs);
  const picks = checklist({ legend: 'Orgs', items: choices.orgs, selected: current.map((o) => o.orgId) });
  const customers = checklist({ legend: 'Also cover the customers of', items: choices.integrators,
    selected: current.filter((o) => o.includeChildren).map((o) => o.orgId), empty: 'No integrator orgs.' });
  choices.integrators.forEach(({ value }) => {
    const parent = picks.boxOf(value);
    const child = customers.boxOf(value);
    child?.addEventListener('change', () => { if (child.checked && parent) parent.checked = true; });
    parent?.addEventListener('change', () => { if (!parent.checked && child) child.checked = false; });
  });
  const known = new Set(choices.orgs.map((o) => o.value));
  return {
    nodes: choices.integrators.length ? [picks.node, customers.node] : [picks.node],
    entries: () => scopeEntries(picks.values(), customers.values(), current, known),
  };
}
