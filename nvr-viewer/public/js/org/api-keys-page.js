/**
 * API keys (#/settings/api-keys, spec §7, §12.3; apiKeys.manage and the api.keys feature; the server
 * asks for a recent sign-in first). A list of keys with Revoke, and New key…: a name, what the key may
 * do, optionally some sites and an end date. The key itself is shown once, with Copy.
 * A key may only hold what its maker holds, and never a management or sensitive permission (as
 * src/policy/rights.js apiKeyMayHold); the server checks again.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog } from '../ui-kit.js';
import { field, messageLine } from '../auth/form-kit.js';
import { checklist } from './checklist.js';
import { formDialog, linkDialog } from './org-dialog.js';
import { shortDate } from './members-model.js';

/** Never given to a key (src/policy/rights.js API_KEY_EXCLUDED_PERMS); sensitive ones are left out too. */
export const KEY_EXCLUDED = Object.freeze(['members.manage', 'groups.manage', 'roles.manage', 'grants.manage', 'grants.crossOrg',
  'shareLinks.manage', 'apiKeys.manage', 'org.settings', 'org.owner', 'billing.manage', 'customers.manage', 'support.approve']);

/**
 * The permissions a key made by this person may hold. Pure, for tests.
 * @param {{ key: string, sensitive?: boolean, entitled?: boolean, description?: string }[]} catalogue
 * @param {(perm: string) => boolean} holds
 */
export function keyScopes(catalogue, holds) {
  return catalogue.filter((p) => !p.sensitive && p.entitled !== false && !KEY_EXCLUDED.includes(p.key) && holds(p.key));
}

/** "Last used 22 Dec from 203.0.113.5" / "Never used". @param {object} k */
export function keyLine(k) {
  const used = k.lastUsedAt ? `Last used ${shortDate(k.lastUsedAt)}${k.lastUsedIp ? ` from ${k.lastUsedIp}` : ''}` : 'Never used';
  const ends = k.revokedAt ? `Revoked ${shortDate(k.revokedAt)}` : k.expiresAt ? `${k.active ? 'Ends' : 'Ended'} ${shortDate(k.expiresAt)}` : 'No end date';
  const scopes = `${k.scopes?.length ?? 0} ${k.scopes?.length === 1 ? 'permission' : 'permissions'}`;
  return [`nvrk_${k.prefix}_…`, scopes, k.siteIds?.length ? `${k.siteIds.length} site(s)` : 'Whole organisation', ends, used].join(' · ');
}

const DAY_END = (day) => new Date(`${day}T23:59:59`).toISOString();

/** The New key form. */
function keyFields(scopes, sites) {
  const name = field({ label: 'Name', name: 'name', autocomplete: 'off', hint: 'What uses it, for example "Shop door sensor".', attrs: { required: '', maxlength: '60' } });
  const perms = checklist({ legend: 'What the key may do', items: scopes.map((p) => ({ value: p.key, label: p.description || p.key, hint: p.key })),
    empty: 'You hold no permission a key can be given.' });
  const where = sites.length > 1 ? checklist({ legend: 'Only these sites (none ticked: the whole organisation)', items: sites.map((s) => ({ value: s.id, label: s.name })) }) : null;
  const until = field({ label: 'Ends on (optional)', name: 'expiresAt', type: 'date', autocomplete: 'off' });
  const note = el('p', { className: 'muted', text: 'Keys can\'t manage members, roles, sharing, settings or other keys: those need a person.' });
  return {
    nodes: [name.node, perms.node, note, where?.node ?? null, until.node],
    values: () => {
      const day = String(until.input.value ?? '').trim();
      const siteIds = where?.values() ?? [];
      return { name: String(name.input.value ?? '').trim(), scopes: perms.values(), ...(siteIds.length ? { siteIds } : {}), ...(day ? { expiresAt: DAY_END(day) } : {}) };
    },
  };
}

function checkKey(body) {
  const issues = [
    !body.name ? { path: 'name', message: 'Give the key a name.' } : null,
    !body.scopes.length ? { path: '', message: 'Tick at least one thing the key may do.' } : null,
    body.expiresAt && Date.parse(body.expiresAt) <= Date.now() ? { path: 'expiresAt', message: 'Pick a day that hasn\'t passed.' } : null,
  ].filter(Boolean);
  if (issues.length) throw Object.assign(new Error(issues[0].message), { code: 'VALIDATION', details: { issues } });
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object }} deps
 */
export function createApiKeysPage(root, { api, caps }) {
  const message = messageLine();
  let keys = [];
  const orgId = () => caps.current()?.org?.id;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page' }, children));

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading API keys…' })]);
    try {
      keys = await api.apiKeys(orgId());
      render();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  async function refresh(note) {
    try {
      keys = await api.apiKeys(orgId());
      render();
      if (note) message.info(note);
    } catch (err) {
      message.error(err.message);
    }
  }

  async function newKey() {
    message.clear();
    try {
      const [catalogue, sites] = await Promise.all([api.permissions(), api.sites(orgId()).catch(() => [])]);
      const form = keyFields(keyScopes(catalogue, (p) => caps.can(p)), sites);
      const made = await formDialog({
        title: 'New API key', fields: form.nodes, submitLabel: 'Create key', busyText: 'Creating…',
        submit: () => { const body = form.values(); checkKey(body); return api.createApiKey(orgId(), body); },
      });
      if (!made) return;
      await linkDialog({ title: 'Copy your new key', text: 'Copy this key now and keep it somewhere safe. You won\'t see it again: if it is lost, revoke it and make a new one.', link: made.key, linkLabel: 'API key' });
      await refresh('Key created.');
    } catch (err) {
      message.error(err.message);
    }
  }

  async function revoke(k) {
    const yes = await confirmDialog({ title: `Revoke ${k.name}?`, text: 'Anything using this key stops working at once. This can\'t be undone.', confirmLabel: 'Revoke key', danger: true });
    if (!yes) return;
    try {
      await api.revokeApiKey(orgId(), k.id);
      await refresh(`${k.name} is revoked.`);
    } catch (err) {
      message.error(err.message);
    }
  }

  const row = (k) => el('li', { className: 'settings-item' }, [
    icon('key', { size: 20 }),
    el('div', { className: 'settings-item-text' }, [
      el('strong', { text: k.name }),
      el('span', { className: 'muted', text: keyLine(k) }),
      // Its maker's membership is suspended: the key gives nothing until they are active again (it can still be revoked).
      k.active && k.paused ? el('span', { className: 'org-chip', text: 'Paused: the person who made it is suspended' }) : null,
    ].filter(Boolean)),
    k.active ? el('button', { className: 'btn btn-quiet btn-sm', text: 'Revoke', attrs: { type: 'button', 'aria-label': `Revoke ${k.name}` }, on: { click: () => revoke(k) } })
      : el('span', { className: 'org-chip', text: k.revokedAt ? 'Revoked' : 'Ended' }),
  ]);

  function render() {
    const live = keys.filter((k) => k.active);
    const limit = caps.current()?.limits?.['limit.apiKeys']?.max;
    const full = Number.isFinite(limit) && live.length >= limit;
    const add = el('button', { className: 'btn btn-primary btn-sm', attrs: { type: 'button', ...(full ? { disabled: '', title: 'Your plan\'s limit of keys is reached' } : {}) }, on: { click: newKey } },
      [icon('plus', { size: 14 }), el('span', { text: 'New key…' })]);
    page([el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-keys-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'API keys', attrs: { id: 'org-keys-title' } }), add]),
      el('p', { className: 'muted', text: 'For other systems that read from this organisation. Each key does only what you tick for it.' }),
      message.node,
      keys.length ? el('ul', { className: 'settings-list' }, [...live, ...keys.filter((k) => !k.active)].map(row))
        : el('p', { className: 'muted', text: 'No API keys yet.' }),
    ])]);
  }

  return Object.freeze({ enter });
}
