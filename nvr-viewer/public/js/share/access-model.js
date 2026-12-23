/**
 * What the "give access" screen holds, kept pure for tests. A row is one ticked place with what may be done
 * there and its limits:
 *   { resource: {type, id, name}, what: {roleId} | {actions: string[]}, limits: object, grantId?: string }
 * rows is a Map of placeKey -> row; every change makes a new Map. "Everything" is the org's own row: with a
 * role and no limits it is the person's role in the organisation, otherwise a share of the whole organisation.
 */
import { actionWords, actionsOf, andList, exactRole, extraWords, permissionsOf } from './access-actions.js';
import { conditionsText, resourceWords } from './share-model.js';
import { withoutEmpty } from './grant-fields.js';

const LIMITS = Object.freeze(['validFrom', 'validUntil', 'schedule', 'ipAllow', 'playbackMaxDays', 'note']);
/** The limits a plan can lack (src/tenancy/grants.js FIELD_FEATURES), by the feature each needs. */
const LOCKABLE = Object.freeze({ schedule: 'sharing.schedules', ipAllow: 'sharing.ipAllowlist' });
export const PLACES_ONLY = 'places_only';
export const EVERYTHING = 'org';
/** Roles that run the organisation. */
export const RUNS_THE_ORG = new Set(['owner', 'admin']);

export const placeKey = (r) => (r.type === 'org' ? EVERYTHING : `${r.type}:${r.id}`);
export const limitsOf = (g) => withoutEmpty(Object.fromEntries(LIMITS.map((k) => [k, g?.[k]])));
const isLimited = (row) => Object.keys(row.limits).length > 0;
/** A role that gives something: the built-in for "chosen places only" and empty custom roles do not. */
export const givesSomething = (role) => (role?.permissions ?? []).length > 0;

export const withRow = (rows, row) => new Map([...rows, [placeKey(row.resource), row]]);
export const withoutRow = (rows, key) => new Map([...rows].filter(([k]) => k !== key));
/** The ticked place that already gives access to what is inside it: the nearest one above, or null. @param {string[]} above nearest first */
export const coveredBy = (rows, above) => rows.get(above.find((key) => rows.has(key))) ?? null;
/** Every row changed the same way, except those of `keep`. */
export const eachRow = (rows, change, keep = []) => new Map([...rows].map(([k, row]) => [k, keep.includes(k) ? row : { ...row, ...change }]));

/**
 * What someone has now, as rows: their role in the organisation (unless it gives nothing) and the shares made
 * to them directly. A second share of the same place cannot be shown in one row: it is counted in `others`
 * and left alone.
 * @param {{ subject: {type: string, id: string}, role?: {id: string}|null, grants: object[], roles: object[], orgId: string }} from
 * @returns {{ rows: Map<string, object>, others: number }}
 */
export function rowsOf({ subject, role = null, grants, roles, orgId }) {
  let rows = new Map();
  let others = 0;
  if (role && givesSomething(roles.find((r) => r.id === role.id))) {
    rows = withRow(rows, { resource: { type: 'org', id: orgId, name: null }, what: { roleId: role.id }, limits: {} });
  }
  for (const g of grants.filter((x) => x.subject?.type === subject.type && x.subject.id === subject.id)) {
    if (rows.has(placeKey(g.resource))) others += 1;
    else rows = withRow(rows, { resource: g.resource, what: { roleId: g.role.id }, limits: limitsOf(g), grantId: g.id });
  }
  return { rows, others };
}

/**
 * Rows copied to someone else: without the ids of the shares they came from. A row whose role this person may
 * not give, or whose limits the plan no longer allows, is left out and named (never copied without its limits).
 * @returns {{ rows: Map<string, object>, skipped: string[] }}
 */
export function copyRows(rows, { giveable, feature }) {
  const ids = new Set(giveable.map((r) => r.id));
  const locked = (row) => Object.entries(LOCKABLE).some(([k, f]) => row.limits[k] && !feature(f));
  const ok = (row) => ids.has(row.what.roleId) && !locked(row);
  const copy = ({ grantId, ...row }) => row;
  return { rows: new Map([...rows].filter(([, r]) => ok(r)).map(([k, r]) => [k, copy(r)])),
    skipped: [...rows.values()].filter((r) => !ok(r)).map((r) => placeWords(r.resource)) };
}

/** Is this row the person's role in the organisation, rather than a share? */
const isOrgRole = (row, subjectType) => subjectType !== 'group' && row?.resource.type === 'org' && Boolean(row.what.roleId) && !isLimited(row) && !row.grantId;

const entryOf = (row, can) => ({ resource: { type: row.resource.type, id: row.resource.id },
  ...(row.what.roleId ? { roleId: row.what.roleId } : { permissions: permissionsOf(row.what.actions, can) }), ...row.limits });

/** What a new person's invitation carries: their role when "Everything" is one, and the other places. */
export function invitationBody(rows, can) {
  const everything = rows.get(EVERYTHING);
  const role = isOrgRole(everything, 'user') ? everything.what.roleId : null;
  return { ...(role ? { roleId: role } : {}), access: [...rows.values()].filter((r) => !(role && r === everything)).map((r) => entryOf(r, can)) };
}

const same = (a, b) => JSON.stringify([a.what, limitsOf(a.limits)]) === JSON.stringify([b.what, limitsOf(b.limits)]);

/**
 * Only what changed for someone already here: shares to make, shares to take away, and their role.
 * @param {{ before: Map<string, object>, after: Map<string, object>, subjectType: 'user'|'group', roles: object[],
 *   can: object }} edit
 * @returns {{ roleId?: string, access: object[], revoke: string[] }}
 */
export function changesBetween({ before, after, subjectType, roles, can }) {
  const roleRow = (rows) => { const row = rows.get(EVERYTHING); return isOrgRole(row, subjectType) ? row : null; };
  const shares = (rows) => [...rows].filter(([, row]) => row !== roleRow(rows));
  const [was, is] = [roleRow(before)?.what.roleId ?? null, roleRow(after)?.what.roleId ?? null];
  const kept = (key, row) => { const old = before.get(key); return Boolean(old?.grantId) && old !== roleRow(before) && same(old, row); };
  const now = new Map(shares(after));
  return {
    ...(was === is ? {} : { roleId: is ?? roles.find((r) => r.key === PLACES_ONLY)?.id }),
    access: shares(after).filter(([key, row]) => !kept(key, row)).map(([, row]) => entryOf(row, can)),
    revoke: shares(before).filter(([key, row]) => row.grantId && !(now.has(key) && kept(key, now.get(key)))).map(([, row]) => row.grantId),
  };
}

export const nothingChanged = (c) => c.roleId === undefined && c.access.length === 0 && c.revoke.length === 0;

/** Rows whose chosen actions match no role yet. */
export const rowsNeedingRole = (rows, roles, can) => [...rows.values()]
  .filter((r) => r.what.actions?.length && !exactRole(roles, permissionsOf(r.what.actions, can)));

/** The problem with the rows before they are sent, or null. @param {{ roles: object[], can: object, canMakeRoles: boolean }} opts */
export function rowsProblem(rows, { roles, can, canMakeRoles }) {
  const empty = [...rows.values()].find((r) => r.what.actions && permissionsOf(r.what.actions, can).length === 0);
  if (empty) return `Choose what they can do on ${placeWords(empty.resource)}, or untick it.`;
  const [unmatched] = canMakeRoles ? [] : rowsNeedingRole(rows, roles, can);
  return unmatched ? `No role has exactly the actions you chose for ${placeWords(unmatched.resource)}, and you can't make new roles here. Pick one of the roles in the list instead.` : null;
}

/**
 * The limits read from the form, with those the plan no longer lets them change kept as they were.
 * @param {object} before the row's limits @param {object} value limitFields' value @param {(feature: string) => boolean} feature
 */
export function limitsAfter(before, value, feature) {
  const locked = Object.fromEntries(Object.entries(LOCKABLE).filter(([, f]) => !feature(f)).map(([k]) => [k, before[k]]));
  return limitsOf({ ...value, ...locked });
}

/** The same limits for every row except those of `keep`; each keeps its own where the plan has locked them. */
export const limitEach = (rows, value, feature, keep = []) => new Map([...rows].map(([k, row]) => [k,
  keep.includes(k) ? row : { ...row, limits: limitsAfter(row.limits, value, feature) }]));

/** "Gate 1", "site Main", "everything". */
export function placeWords(r) {
  if (r.type === 'org') return 'everything';
  return r.type === 'camera' && r.name ? r.name : resourceWords(r);
}

/** What a row allows, in words: "watch live and hear sound", or a role's name with what it includes. */
export function whatWords(row, roles) {
  if (row.what.actions) return actionWords(row.what.actions);
  const role = roles.find((r) => r.id === row.what.roleId);
  if (RUNS_THE_ORG.has(role?.key)) {
    return `do everything an ${role.name} can${row.resource.type === 'org' ? ', including managing members, shares, roles and recorders,' : ''}`;
  }
  return actionWords(actionsOf(role?.permissions ?? [], row.resource.type)) || `do what ${role?.name ?? 'the role'} allows`;
}

/**
 * What a row's role gives beyond the actions above, as a sentence, or ''. Without it, a role that also manages
 * members or recorders would read as "can watch live".
 */
function extraText(row, roles) {
  const role = roles.find((r) => r.id === row.what.roleId);
  if (!role || RUNS_THE_ORG.has(role.key)) return '';
  const { type } = row.resource;
  const extra = extraWords(role.permissions ?? [], type);
  if (!extra.length) return '';
  return ` The role ${role.name} ${actionsOf(role.permissions, type).length ? 'also lets' : 'lets'} them ${andList(extra)}.`;
}

/**
 * The summary, one sentence for each different access: "Ravi can watch live on Gate 1." with its limits apart.
 * @returns {{ text: string, limits: string }[]}
 */
export function summaryLines(who, rows, roles, now = Date.now()) {
  const groups = new Map();
  for (const row of rows.values()) {
    const what = whatWords(row, roles);
    const limits = conditionsText(row.limits, now).join(' · ');
    const extra = extraText(row, roles);
    const key = `${what}|${limits}|${extra}`;
    groups.set(key, { what, limits, extra, places: [...(groups.get(key)?.places ?? []), placeWords(row.resource)] });
  }
  return [...groups.values()].filter((g) => g.what)
    .map((g) => ({ text: `${who} can ${g.what} on ${andList(g.places)}.${g.extra}`, limits: g.limits }));
}
