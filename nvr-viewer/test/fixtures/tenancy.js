// T3.4: the shared tenancy world (spec §14.3), on the real schema (PGlite). One builder, buildTenancy(),
// writes it with SQL as the superuser for now; when the services land (T3.12) only its body changes.
//
//   platform "Platform" (internal)  staff: super (Super Admin, all), padmin (Platform Admin, SecureCo + its
//                                   customers), support (Support, Acme only), auditor (all), billing (all)
//   "MoreYeahs" (business)          my-owner, my-admin, my-installer; site Office, recorder M1 (2 cameras)
//   integrator "SecureCo"           sec-owner; override: live.talk off (a ceiling for its customers)
//     "Acme" (business)             acme-owner, -admin, -operator, -viewer, -guard, -contractor; sites Main, Gate;
//                                   A1 (Main, 4 cameras), A2 (Gate, 2 cameras); group Managers (viewer) with
//                                   operator on A1; guard: guard role on Gate 22:00-06:00; contractor: installer
//                                   on A2 from 192.0.2.0/24; org grant to MoreYeahs: viewer on Main;
//                                   API keys, guest links
//     "Beta" (pro)                  beta-owner, beta-viewer; B1 (2 cameras); IP list 203.0.113.0/24; override:
//                                   settings.write on; B1 camera 1 shared with acme-viewer until DAY + 1 h
//   "Solo" (free, personal)         solo; S1 (1 camera)
//   "Closed" (business, suspended)  closed-owner; C1 (1 camera)
//   kill switch: tools.reconnect

import { syncCatalogue } from '../../src/policy/sync.js';
import { readSnapshot } from '../../src/policy/snapshot.js';
import { can } from '../../src/policy/can.js';
import { frozenSet } from '../../src/policy/frozen.js';

const HOUR = 3600e3;
const DAY_MS = 24 * HOUR;
/** Tuesday 2026-12-22 12:00 in Asia/Kolkata. */
export const DAY = Date.UTC(2026, 11, 22, 6, 30);
/** The same Tuesday, 23:00 in Asia/Kolkata (inside the guard's night window). */
export const NIGHT = Date.UTC(2026, 11, 22, 17, 30);
export const IPS = Object.freeze({ office: '203.0.113.7', other: '198.51.100.9', contractor: '192.0.2.10' });

const iso = (ms) => new Date(ms).toISOString();

/**
 * @param {import('../helpers/test-db.js').TestDb} t
 * @returns {Promise<Tenancy>}
 */
export async function buildTenancy(t) {
  const q = (sql, params) => t.admin.query(sql, params);
  const id = async (sql, params) => (await q(`${sql} returning id`, params)).rows[0].id;
  await t.systemFor('src/server.js').system('policy-load', (x) => syncCatalogue(x));
  const roles = Object.fromEntries((await q('select key, id from app.roles where org_id is null')).rows
    .map((r) => [r.key, r.id]));
  const ids = { orgs: {}, users: {}, sites: {}, recorders: {}, cameras: {}, keys: {}, links: {}, sessions: {} };

  const org = async (key, name, kind, plan, extra = {}) => {
    ids.orgs[key] = await id(`insert into app.orgs (slug, name, kind, plan_key, parent_org_id, status, security)
      values ($1, $2, $3, $4, $5, $6, $7)`, [key, name, kind, plan, extra.parent ?? null, extra.status ?? 'active',
      JSON.stringify(extra.security ?? {})]);
  };
  await org('platform', 'Platform', 'platform', 'internal');
  await org('moreyeahs', 'MoreYeahs', 'business', 'business');
  await org('secureco', 'SecureCo', 'integrator', 'integrator');
  await org('acme', 'Acme', 'business', 'business', { parent: ids.orgs.secureco });
  await org('beta', 'Beta', 'business', 'pro', { parent: ids.orgs.secureco,
    security: { ipAllowlist: ['203.0.113.0/24'] } });
  await org('solo', 'Solo', 'personal', 'free');
  await org('closed', 'Closed', 'business', 'business', { status: 'suspended' });

  for (const name of ['super', 'padmin', 'support', 'auditor', 'billing', 'my-owner', 'my-admin', 'my-installer',
    'sec-owner', 'acme-owner', 'acme-admin', 'acme-operator', 'acme-viewer', 'acme-guard', 'acme-contractor',
    'beta-owner', 'beta-viewer', 'solo', 'closed-owner', 'nobody']) {
    ids.users[name] = await id('insert into app.users (email, display_name) values ($1, $2)', [`${name}@x.test`, name]);
  }
  const staffRole = await id(`insert into app.roles (org_id, name, scope) values ($1, 'Staff', 'org')`, [ids.orgs.acme]);
  await q(`insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, 'views.read')`,
    [staffRole, ids.orgs.acme]);
  const member = (orgKey, user, roleId) => q('insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3)',
    [ids.orgs[orgKey], ids.users[user], roleId]);
  for (const [orgKey, user, roleKey] of [['moreyeahs', 'my-owner', 'owner'], ['moreyeahs', 'my-admin', 'admin'],
    ['moreyeahs', 'my-installer', 'installer'], ['secureco', 'sec-owner', 'owner'], ['acme', 'acme-owner', 'owner'],
    ['acme', 'acme-admin', 'admin'], ['acme', 'acme-operator', 'operator'], ['acme', 'acme-viewer', 'viewer'],
    ['beta', 'beta-owner', 'owner'], ['beta', 'beta-viewer', 'viewer'], ['solo', 'solo', 'owner'],
    ['closed', 'closed-owner', 'owner'], ['platform', 'super', 'owner']]) await member(orgKey, user, roles[roleKey]);
  await member('acme', 'acme-guard', staffRole);
  await member('acme', 'acme-contractor', staffRole);

  await buildDevices(q, id, ids);
  await buildSharing(q, id, ids, roles);
  await buildPlatform(q, id, ids, roles);
  return tenancy(t, ids);
}

async function buildDevices(q, id, ids) {
  const site = async (orgKey, name) => {
    ids.sites[`${orgKey}/${name}`] = await id('insert into app.sites (org_id, name) values ($1, $2)', [ids.orgs[orgKey], name]);
  };
  for (const [orgKey, name] of [['moreyeahs', 'Office'], ['acme', 'Main'], ['acme', 'Gate'], ['beta', 'Main'],
    ['solo', 'Home'], ['closed', 'Main']]) await site(orgKey, name);
  const recorder = async (name, publicId, siteKey, cameras) => {
    const orgKey = siteKey.split('/')[0];
    const recId = await id(`insert into app.recorders (public_id, org_id, site_id, name, vendor, connection)
      values ($1, $2, $3, $4, 'hikvision', 'direct')`, [publicId, ids.orgs[orgKey], ids.sites[siteKey], name]);
    ids.recorders[name] = { id: recId, publicId, orgKey };
    for (let no = 1; no <= cameras; no += 1) {
      ids.cameras[`${name}#${no}`] = await id('insert into app.cameras (org_id, recorder_id, camera_no) values ($1, $2, $3)',
        [ids.orgs[orgKey], recId, no]);
    }
  };
  await recorder('M1', 'e1000001', 'moreyeahs/Office', 2);
  await recorder('A1', 'a1000001', 'acme/Main', 4);
  await recorder('A2', 'a2000002', 'acme/Gate', 2);
  await recorder('B1', 'b1000001', 'beta/Main', 2);
  await recorder('S1', 'f1000001', 'solo/Home', 1);
  await recorder('C1', 'c1000001', 'closed/Main', 1);
}

async function buildSharing(q, id, ids, roles) {
  const acme = ids.orgs.acme;
  const by = ids.users['acme-owner'];
  const managers = await id(`insert into app.groups (org_id, name) values ($1, 'Managers')`, [acme]);
  await q('insert into app.group_members (org_id, group_id, user_id) values ($1, $2, $3)', [acme, managers, ids.users['acme-viewer']]);
  const grant = (orgKey, cols, values) => q(`insert into app.grants (org_id, created_by, ${cols.join(', ')})
    values ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')})`, [ids.orgs[orgKey], by, ...values]);
  await grant('acme', ['subject_type', 'subject_group_id', 'resource_type', 'recorder_id', 'role_id'],
    ['group', managers, 'recorder', ids.recorders.A1.id, roles.operator]);
  await grant('acme', ['subject_type', 'subject_user_id', 'resource_type', 'site_id', 'role_id', 'schedule'],
    ['user', ids.users['acme-guard'], 'site', ids.sites['acme/Gate'], roles.guard,
      JSON.stringify({ tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '22:00', to: '06:00' }] })]);
  await grant('acme', ['subject_type', 'subject_user_id', 'resource_type', 'recorder_id', 'role_id', 'ip_allow', 'valid_until'],
    ['user', ids.users['acme-contractor'], 'recorder', ids.recorders.A2.id, roles.installer, ['192.0.2.0/24'],
      iso(DAY + 30 * DAY_MS)]);
  await grant('acme', ['subject_type', 'subject_org_id', 'resource_type', 'site_id', 'role_id'],
    ['org', ids.orgs.moreyeahs, 'site', ids.sites['acme/Main'], roles.viewer]);
  await grant('beta', ['subject_type', 'subject_user_id', 'resource_type', 'camera_id', 'role_id', 'valid_until'],
    ['user', ids.users['acme-viewer'], 'camera', ids.cameras['B1#1'], roles.live_only, iso(DAY + HOUR)]);

  const key = async (name, scopes, extra = {}) => {
    ids.keys[name] = await id(`insert into app.api_keys (org_id, name, prefix, secret_hash, scopes, site_ids, created_by,
      expires_at) values ($1, $2, $3, convert_to($2, 'utf8'), $4, $5, $6, $7)`, [acme, name, `p${name.slice(0, 7)}`, scopes,
      extra.siteIds ?? null, by, extra.expiresAt ? iso(extra.expiresAt) : null]);
  };
  await key('acme', ['recorders.read', 'live.view', 'playback.view', 'members.manage']);
  await key('gate', ['live.view'], { siteIds: [ids.sites['acme/Gate']] });
  await key('old', ['live.view'], { expiresAt: DAY - 40 * DAY_MS });
  await key('expired', ['live.view'], { expiresAt: DAY - DAY_MS });

  const link = async (name, camera, perms, from, until, ipAllow = null) => {
    ids.links[name] = await id(`insert into app.share_links (org_id, token_hash, resource_type, camera_id, permissions,
      valid_from, valid_until, ip_allow, created_by) values ($1, convert_to($2, 'utf8'), 'camera', $3, $4, $5, $6, $7, $8)`,
    [acme, name, ids.cameras[camera], perms, iso(from), iso(until), ipAllow, by]);
  };
  await link('a1cam1', 'A1#1', ['live.view'], DAY - HOUR, DAY + DAY_MS);
  await link('ip', 'A1#2', ['live.view', 'playback.view'], DAY - HOUR, DAY + DAY_MS, ['192.0.2.0/24']);
  await link('expired', 'A1#3', ['live.view'], DAY - 3 * DAY_MS, DAY - 2 * DAY_MS);
}

async function buildPlatform(q, id, ids, roles) {
  const by = ids.users.super;
  const staff = async (user, roleKey, scope, orgs = []) => {
    await q(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by) values ($1, $2, $3, $4)`,
      [ids.users[user], roles[roleKey], scope, by]);
    for (const [orgKey, children] of orgs) {
      await q('insert into app.platform_staff_orgs (user_id, org_id, include_children) values ($1, $2, $3)',
        [ids.users[user], ids.orgs[orgKey], children]);
    }
  };
  await staff('super', 'super_admin', 'all');
  await staff('padmin', 'platform_admin', 'list', [['secureco', true]]);
  await staff('support', 'support', 'list', [['acme', false]]);
  await staff('auditor', 'auditor', 'all');
  await staff('billing', 'billing', 'all');

  const session = async (name, user, orgKey, mode, extra = {}) => {
    const auth = await id(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version, idle_expires_at,
      absolute_expires_at) values (convert_to($1, 'utf8'), 'user', $2, now(), 1, now() + interval '1 day',
      now() + interval '1 day')`, [`s-${name}`, ids.users[user]]);
    ids.sessions[name] = await id(`insert into app.support_sessions (staff_user_id, org_id, mode, target_user_id, reason,
      write_allowed, auth_session_id, expires_at) values ($1, $2, $3, $4, 'fixture support session', $5, $6, $7)`,
    [ids.users[user], ids.orgs[orgKey], mode, extra.target ? ids.users[extra.target] : null, extra.write === true, auth,
      iso(DAY + HOUR)]);
  };
  await session('support@acme', 'support', 'acme', 'enter');
  await session('support@acme:rw', 'support', 'acme', 'enter', { write: true });
  await session('support@beta', 'support', 'beta', 'enter');
  await session('padmin@acme:rw', 'padmin', 'acme', 'enter', { write: true });
  await session('auditor@acme', 'auditor', 'acme', 'enter');
  await session('billing@acme:rw', 'billing', 'acme', 'enter', { write: true });
  await session('super@closed', 'super', 'closed', 'enter');
  await session('super>acme-viewer', 'super', 'acme', 'impersonate', { target: 'acme-viewer' });
  await session('super>acme-admin:rw', 'super', 'acme', 'impersonate', { target: 'acme-admin', write: true });
  await session('support>acme-admin:rw', 'support', 'acme', 'impersonate', { target: 'acme-admin', write: true });

  await q(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by) values
    ($1, 'live.talk', false, 'fixture ceiling', $3), ($2, 'settings.write', true, 'fixture upgrade', $3)`,
  [ids.orgs.secureco, ids.orgs.beta, by]);
  await q(`insert into app.platform_switches (feature_key, enabled, reason, changed_by)
    values ('tools.reconnect', false, 'fixture kill switch', $1)`, [by]);
  await q('update app.platform_state set version = version + 1');
}

/**
 * @typedef {{ ids: object, principal: (name: string, opts?: { at?: number, auth?: 'stale' }) => Promise<object>,
 *   ref: (name: string) => object, decide: (row: { who: string, perm: string, res: string|null, at?: number,
 *   ip?: string, auth?: 'stale', totp?: boolean }) => Promise<import('../../src/policy/decision.js').Decision> }} Tenancy
 */
function tenancy(t, ids) {
  const sys = t.systemFor('src/policy/snapshot.js');
  const rows = (sql, params) => t.admin.query(sql, params).then((r) => r.rows);
  const snapshots = new Map();

  async function staffOf(userId) {
    const [s] = await rows(`select ps.org_scope, r.key, r.id from app.platform_staff ps join app.roles r
      on r.id = ps.platform_role_id where ps.user_id = $1 and ps.revoked_at is null`, [userId]);
    if (!s) return undefined;
    const perms = await rows('select permission from app.role_permissions where role_id = $1', [s.id]);
    const orgs = await rows('select org_id, include_children from app.platform_staff_orgs where user_id = $1', [userId]);
    return { roleKey: s.key, platformPerms: frozenSet(perms.map((p) => p.permission)), orgScope: s.org_scope,
      orgs: new Map(orgs.map((o) => [o.org_id, o.include_children])) };
  }

  async function userPrincipal(userId, at, auth) {
    return { kind: 'user', userId, sessionId: `s-${userId}`, authAt: auth === 'stale' ? at - HOUR : at - 2 * 60e3,
      amr: ['pwd', 'otp'], staff: await staffOf(userId) };
  }

  async function principal(name, { at = DAY, auth } = {}) {
    const [kind, rest] = /^(key|link):/.test(name) ? name.split(/:(.*)/) : ['user', name];
    if (kind === 'key') {
      const [k] = await rows('select * from app.api_keys where id = $1', [ids.keys[rest]]);
      return { kind: 'apiKey', apiKey: { id: k.id, orgId: k.org_id, scopes: frozenSet(k.scopes), siteIds: k.site_ids ?? [],
        expiresAt: k.expires_at ? k.expires_at.getTime() : undefined } };
    }
    if (kind === 'link') {
      const [l] = await rows('select *, ip_allow::text[] as ips from app.share_links where id = $1', [ids.links[rest]]);
      return { kind: 'guest', shareLink: { id: l.id, orgId: l.org_id, kind: l.resource_type,
        resource: { type: 'camera', orgId: l.org_id, cameraId: l.camera_id }, perms: frozenSet(l.permissions),
        validFrom: l.valid_from, validUntil: l.valid_until, ipAllow: l.ips } };
    }
    if (ids.sessions[name]) return sessionPrincipal(name, at, auth);
    return userPrincipal(ids.users[name], at, auth);
  }

  async function sessionPrincipal(name, at, auth) {
    const [s] = await rows('select * from app.support_sessions where id = $1', [ids.sessions[name]]);
    const base = await userPrincipal(s.staff_user_id, at, auth);
    return { ...base, support: { id: s.id, orgId: s.org_id, mode: s.mode, staffUserId: s.staff_user_id,
      targetUserId: s.target_user_id ?? undefined, writeAllowed: s.write_allowed, expiresAt: s.expires_at.getTime(),
      breakGlass: s.break_glass } };
  }

  function ref(name) {
    if (ids.orgs[name]) return { type: 'org', orgId: ids.orgs[name] };
    if (ids.sites[name]) return { type: 'site', orgId: ids.orgs[name.split('/')[0]], siteId: ids.sites[name] };
    const [recName, no] = name.split('#');
    const rec = ids.recorders[recName];
    if (!rec) throw new Error(`tenancy: unknown resource ${name}`);
    const orgId = ids.orgs[rec.orgKey];
    return no === undefined ? { type: 'recorder', orgId, recorderId: rec.publicId }
      : { type: 'camera', orgId, recorderId: rec.publicId, cameraNo: Number(no) };
  }

  async function snapshotFor(orgId, userId, now) {
    const key = `${orgId}|${userId}|${now}`;
    if (!snapshots.has(key)) {
      snapshots.set(key, sys.system('policy-load', (x) => readSnapshot(x, { orgId, userId, now })).then((b) => b.snapshot));
    }
    return snapshots.get(key);
  }

  async function decide({ who, perm, res, at = DAY, ip = IPS.office, auth, totp }) {
    const p = await principal(who, { at, auth });
    const subject = p.kind !== 'user' ? null : p.support?.mode === 'impersonate' ? p.support.targetUserId : p.userId;
    const r = res ? ref(res) : null;
    const snap = r ? await snapshotFor(r.orgId, subject, at) : null;
    return can(p, perm, r, { now: at, ip, ...(totp ? { totpForPasskey: true } : {}) }, snap);
  }

  return { ids, principal, ref, decide };
}
