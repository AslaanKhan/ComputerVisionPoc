// API key routes for the org mock (spec §12.3; src/web/apikey-routes.js and src/identity/api-keys.js):
//   GET /api/orgs/:org/api-keys -> [key] (never the secret), POST -> 201 {id, key}, DELETE …/:id -> 204.
// For UI tests only.
import { fail, noContent, ok } from './mock-envelope.js';

const EXCLUDED = new Set(['members.manage', 'groups.manage', 'roles.manage', 'grants.manage', 'grants.crossOrg', 'shareLinks.manage',
  'apiKeys.manage', 'org.settings', 'org.owner', 'billing.manage', 'customers.manage', 'support.approve']);
const KEYS = new Set(['name', 'scopes', 'siteIds', 'expiresAt']);
const invalid = (message, details = {}) => fail(400, 'VALIDATION', message, { ...details, issues: [{ path: '', message }] });
const fieldIssue = (path, message) => fail(400, 'VALIDATION', 'Some details are not valid.', { issues: [{ path, message }] });

export function apiKeysState() {
  return {
    apiKeys: [
      { id: 'k1', name: 'Door sensor', prefix: 'abcd2345', scopes: ['live.view'], siteIds: null, createdBy: 'u-ana@example.com',
        createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, lastUsedAt: '2026-12-21T08:00:00.000Z', lastUsedIp: '203.0.113.9', revokedAt: null, active: true, paused: false },
      { id: 'k2', name: 'Old script', prefix: 'zzzz7777', scopes: ['events.view'], siteIds: null, createdBy: 'u2',
        createdAt: '2026-10-01T00:00:00.000Z', expiresAt: null, lastUsedAt: null, lastUsedIp: null, revokedAt: '2026-11-01T00:00:00.000Z', active: false, paused: false },
    ],
  };
}

function create(state, body, permissions) {
  const extra = Object.keys(body).find((k) => !KEYS.has(k));
  if (extra) return fieldIssue(extra, 'Unrecognized key.');
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 60) return fieldIssue('name', 'Too small: expected string to have >=1 characters');
  if (!Array.isArray(body.scopes) || !body.scopes.length) return fieldIssue('scopes', 'Too small: expected array to have >=1 items');
  const known = (p) => permissions.find((x) => x.key === p);
  const barred = body.scopes.filter((p) => EXCLUDED.has(p) || !known(p) || known(p).sensitive);
  if (barred.length) return invalid('An API key cannot hold some of these permissions.', { scopes: barred });
  if (body.expiresAt && Date.parse(body.expiresAt) <= Date.now()) return invalid('The key must expire in the future.');
  if (body.siteIds && body.siteIds.some((id) => !state.sites.some((s) => s.id === id))) return invalid('A site does not exist here.');
  state.nextId += 1;
  const id = `k${state.nextId + 10}`;
  const prefix = `new${String(state.nextId).padStart(5, '2')}`.slice(0, 8);
  state.apiKeys = [{ id, name: body.name.trim(), prefix, scopes: [...new Set(body.scopes)], siteIds: body.siteIds?.length ? body.siteIds : null,
    createdBy: 'u-ana@example.com', createdAt: '2026-12-22T10:00:00.000Z', expiresAt: body.expiresAt ?? null, lastUsedAt: null, lastUsedIp: null,
    revokedAt: null, active: true, paused: false }, ...state.apiKeys];
  return ok({ id, key: `nvrk_${prefix}_${'S'.repeat(43)}` }, 201);
}

/** @param {object} state @param {{ key: string, sensitive: boolean }[]} permissions the catalogue */
export function apiKeysHandlers(state, permissions) {
  const allowed = () => state.orgPerms.includes('apiKeys.manage');
  const denied = () => fail(403, 'PERMISSION_DENIED', 'You do not have permission to do that.');
  return [
    ['GET', /^api\/orgs\/o\d\/api-keys$/, () => (allowed() ? ok(state.apiKeys) : denied())],
    ['POST', /^api\/orgs\/o\d\/api-keys$/, (m, body) => (allowed() ? create(state, body, permissions) : denied())],
    ['DELETE', /^api\/orgs\/o\d\/api-keys\/([^/]+)$/, (m) => {
      if (!allowed()) return denied();
      const k = state.apiKeys.find((x) => x.id === m[1] && !x.revokedAt);
      if (!k) return fail(404, 'NOT_FOUND', 'Not found.');
      state.apiKeys = state.apiKeys.map((x) => (x === k ? { ...x, revokedAt: '2026-12-22T10:00:00.000Z', active: false } : x));
      return noContent();
    }],
  ];
}
