/**
 * Customers (#/settings/customers, spec §6a, §12.9 "An integrator's customers"; customers.manage and the
 * integrator.customers feature). The integrator's customer organisations, each with its plan, its recorders'
 * health (from the fleet view, when the plan has health.fleet and the person health.view) and what it uses;
 * New customer…, Open… (read-only, through customer-enter.js) and Features… (customer-dialogs.js).
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { messageLine } from '../auth/form-kit.js';
import { planName } from './org-switcher.js';
import { enterCustomerDialog } from './customer-enter.js';
import { customerFeatureDialog, newCustomerDialog } from './customer-dialogs.js';
import {
  customerRoom, customerRows, customersError, healthWords, lastSeenWords, totalsWords, usageWords,
} from './customers-model.js';

const STATUS_WORDS = Object.freeze({ suspended: 'Suspended', pending_deletion: 'Being deleted' });

function defaultRestart() {
  history.replaceState(history.state, '', '#/home');
  location.reload();
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object, now?: () => number,
 *   restart?: () => void }} deps  restart: after opening a customer, the app starts again inside it
 */
export function createCustomersPage(root, { api, caps, now = Date.now, restart = defaultRestart }) {
  const message = messageLine();
  let rows = [];
  let totals = null;
  let catalogue = null;
  const doc = () => caps.current();
  const orgId = () => doc()?.org?.id;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page' }, children));
  // The fleet view needs the integrator's health.fleet and the person's health.view; without them the list still shows.
  const seesFleet = () => caps.can('health.view') && caps.feature('health.fleet');

  async function load() {
    const id = orgId();
    const [children, fleet] = await Promise.all([
      api.children(id),
      seesFleet() ? api.fleet(id).catch(() => null) : Promise.resolve(null),
    ]);
    rows = customerRows(children, fleet);
    totals = fleet?.totals ?? null;
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading customers…' })]);
    try {
      await load();
      render();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: customersError(err) })]);
    }
  }

  async function refresh(note) {
    try {
      await load();
      render();
      if (note) message.info(note);
    } catch (err) {
      message.error(customersError(err));
    }
  }

  async function newCustomer() {
    message.clear();
    const made = await newCustomerDialog({ api, orgId: orgId(), orgName: doc()?.org?.name });
    if (made) await refresh(`${made.org?.name ?? 'The customer'} is created.`);
  }

  async function open(row) {
    message.clear();
    const session = await enterCustomerDialog({ api, parent: doc().org, child: row.org });
    if (session) restart();
  }

  async function features(row) {
    message.clear();
    try {
      catalogue ??= await api.featureCatalogue();
    } catch (err) {
      message.error(err.message);
      return;
    }
    const changed = await customerFeatureDialog({ api, orgId: orgId(), child: row.org, catalogue, doc: doc() });
    if (changed) message.info(changed);
  }

  const button = (text, label, onClick) => el('button', { className: 'btn btn-quiet btn-sm', text, attrs: { type: 'button', 'aria-label': label }, on: { click: onClick } });

  function row(r) {
    const health = healthWords(r);
    const status = STATUS_WORDS[r.org.status];
    const facts = [planName(r.org.plan) ? `${planName(r.org.plan)} plan` : '', usageWords(r)].filter(Boolean).join(' · ');
    const live = !status;
    return el('li', { className: 'settings-item org-customer' }, [
      icon('buildings', { size: 20 }),
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: r.org.name }),
        el('span', { className: 'muted', text: facts }),
        el('span', { className: `state ${health.state}`, text: health.text }),
        lastSeenWords(r, now()) ? el('span', { className: 'muted', text: lastSeenWords(r, now()) }) : null,
      ].filter(Boolean)),
      live ? button('Features…', `Features of ${r.org.name}`, () => features(r)) : el('span'),
      live ? button('Open…', `Open ${r.org.name}`, () => open(r)) : el('span', { className: 'org-chip', text: status }),
    ]);
  }

  function totalsStrip() {
    if (!totals) return null;
    return el('ul', { className: 'org-totals', attrs: { 'aria-label': 'All customers' } }, totalsWords(totals).map((t) => el('li', {}, [
      el('span', { className: 'org-total-value', text: t.value }),
      el('span', { className: `org-total-label${t.state ? ` state ${t.state}` : ''}`, text: t.label }),
    ])));
  }

  function render() {
    const room = customerRoom(doc(), rows.length);
    const add = el('button', {
      className: 'btn btn-primary btn-sm',
      attrs: { type: 'button', ...(room.full ? { disabled: '', title: `Your plan allows ${room.max} customers` } : {}) },
      on: { click: newCustomer },
    }, [icon('plus', { size: 16 }), el('span', { text: 'New customer' })]);
    page([
      el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-customers-title' } }, [
        el('div', { className: 'home-block-head' }, [el('h2', { text: 'Customers', attrs: { id: 'org-customers-title' } }), add]),
        el('p', { className: 'muted', text: 'Each customer has its own organisation. You can open one read-only to help them, and give it features within your own plan.' }),
        room.full ? el('p', { className: 'muted', text: `You have ${rows.length} customers, the most your plan allows.` }) : null,
        message.node,
        totalsStrip(),
        rows.length ? el('ul', { className: 'settings-list' }, rows.map(row))
          : el('p', { className: 'muted', text: 'No customers yet. New customer makes one and invites its Owner.' }),
      ].filter(Boolean)),
    ]);
  }

  return Object.freeze({ enter });
}
