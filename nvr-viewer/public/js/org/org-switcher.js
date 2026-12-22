/**
 * The org switcher at the top of the section rail, above Home (spec §13): the current
 * organisation's name and plan, and a menu of the person's organisations, an integrator's
 * customers under it, and "Shared with me". Switching to one of my orgs calls PUT /api/me/active-org;
 * a customer is opened instead (customer-enter.js: a reason, then POST …/children/:child/enter), since
 * its integrator's people are not its members. Either way the page starts again on Home, so Live,
 * Recordings and Settings start fresh with the new rights.
 */
import { el } from '../dom.js';
import { noticeDialog, toggleMenu } from '../ui-kit.js';
import { initialsOf } from '../account/account-model.js';
import { enterCustomerDialog } from './customer-enter.js';

export const PLAN_NAMES = Object.freeze({
  free: 'Free', pro: 'Pro', business: 'Business', integrator: 'Integrator', enterprise: 'Enterprise', internal: 'Internal',
});

/** @param {string|undefined} plan */
export const planName = (plan) => PLAN_NAMES[plan] ?? (plan ? String(plan) : '');

/**
 * The menu: my orgs (the active one checked), each integrator's customers, then orgs that share
 * something with me. An org already listed is not listed again. A customer is opened through its
 * integrator (onEnter(integrator, customer)); the rest are switched to (onPick(id)). Pure, for tests.
 * @param {{ orgs: { id: string, name: string, role?: string, kind?: string }[], activeId: string|undefined,
 *   customers: Record<string, { org: { id: string, name: string } }[]>,
 *   shared: { org: { id: string, name: string } }[], onPick: (id: string) => void,
 *   onEnter?: (integrator: { id: string, name: string }, customer: { id: string, name: string }) => void }} input
 */
export function switcherItems({ orgs, activeId, customers, shared, onPick, onEnter = () => undefined }) {
  const seen = new Set(orgs.map((o) => o.id));
  const item = (o, reason, open = () => onPick(o.id)) => ({ label: o.name, reason, checked: o.id === activeId, onSelect: () => { if (o.id !== activeId) open(); } });
  const items = [{ heading: 'Your organisations' }, ...orgs.map((o) => item(o, o.role))];
  orgs.forEach((o) => {
    const list = (customers[o.id] ?? []).map((c) => c.org).filter((c) => c && !seen.has(c.id));
    list.forEach((c) => seen.add(c.id));
    if (list.length) items.push({ heading: `Customers of ${o.name}` }, ...list.map((c) => item(c, 'Opens read-only', () => onEnter(o, c))));
  });
  const others = shared.map((s) => s.org).filter((o) => o && !seen.has(o.id));
  if (others.length) items.push({ heading: 'Shared with me' }, ...others.map((o) => item(o, 'Shared with you')));
  return items;
}

/**
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object, me: object,
 *   doc?: Document, restart?: () => void }} deps
 */
export function startOrgSwitcher({ api, caps, me, doc = document, restart = defaultRestart }) {
  const nav = doc.querySelector('.app-nav');
  if (!nav) return null;
  const badge = el('span', { className: 'org-switch-badge', attrs: { 'aria-hidden': 'true' } });
  const name = el('span', { className: 'org-switch-name' });
  const plan = el('span', { className: 'org-switch-plan' });
  const button = el('button', {
    className: 'org-switch', attrs: { type: 'button', id: 'org-switch', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
  }, [badge, name, plan]);
  let extras = null;

  function render() {
    const org = caps.current()?.org ?? me?.orgs?.find((o) => o.isActive) ?? {};
    badge.textContent = initialsOf({ displayName: org.name });
    name.textContent = org.name ?? 'Organisation';
    plan.textContent = planName(org.plan);
    button.title = `${org.name ?? 'Organisation'}${org.plan ? ` · ${planName(org.plan)} plan` : ''}. Switch organisation`;
    button.setAttribute('aria-label', button.title);
  }

  /** The customers of my integrator orgs and what is shared with me: asked once, failures ignored. */
  async function loadExtras() {
    if (extras) return extras;
    const orgs = me?.orgs ?? [];
    const integrators = orgs.filter((o) => o.kind === 'integrator');
    const [shared, ...lists] = await Promise.all([
      api.shared().catch(() => []),
      ...integrators.map((o) => api.children(o.id).catch(() => [])),
    ]);
    extras = { shared, customers: Object.fromEntries(integrators.map((o, i) => [o.id, lists[i]])) };
    return extras;
  }

  async function pick(orgId) {
    try {
      await api.setActiveOrg(orgId);
      restart();
    } catch (err) {
      await noticeDialog({ title: 'Couldn\'t switch organisation', text: err.message });
    }
  }

  async function enter(integrator, customer) {
    const session = await enterCustomerDialog({ api, parent: integrator, child: customer });
    if (session) restart();
  }

  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-expanded') === 'true') { toggleMenu(button, []); return; }
    const { shared, customers } = await loadExtras();
    toggleMenu(button, switcherItems({ orgs: me?.orgs ?? [], activeId: caps.current()?.org?.id, customers, shared, onPick: pick, onEnter: enter }),
      { label: 'Switch organisation' });
  });
  caps.onChange(render);
  render();
  doc.getElementById('org-switch')?.remove();
  nav.querySelector('.brand-mark')?.after(button);
  return Object.freeze({ element: button, render });
}

function defaultRestart() {
  history.replaceState(history.state, '', '#/home');
  location.reload();
}
