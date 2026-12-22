// Reading the audit log (spec §12.3, §12.9): the org's log for audit.read, newest first, paged with an
// opaque keyset cursor and filtered by time (`to` exclusive), actor (free text), action (a prefix) and
// resource; CSV export of at most 31 days behind audit.export; and the platform log (platform-visible rows,
// every org or the staff member's), which src/platform runs inside its own system('platform-console')
// transaction after checking platform.audit.read.

import { z } from 'zod';
import { checkFeature } from '../policy/can.js';
import { authorize, orgIdOf, runInOrg } from '../tenancy/actor.js';
import { fromDeny, invalid, parseInput } from '../tenancy/errors.js';
import { csvLine, CSV_HEADER, csvRow } from './csv.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const EXPORT_PAGE = 500;
const MAX_EXPORT_DAYS = 31;
const DAY_MS = 86400e3;
/** 31 calendar days may be an hour longer across a daylight-saving change. */
const MAX_EXPORT_MS = MAX_EXPORT_DAYS * DAY_MS + 3600e3;

const when = z.iso.datetime({ offset: true });
const text = (max) => z.string().trim().min(1).max(max);
const filtersSchema = z.strictObject({
  from: when.optional(), to: when.optional(), actor: text(100).optional(), action: text(100).optional(),
  resource: text(200).optional(), cursor: text(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).optional(),
}).refine((f) => !f.from || !f.to || Date.parse(f.to) > Date.parse(f.from), { message: '`to` must be after `from`.' });
const exportSchema = z.strictObject({ from: when, to: when })
  .refine((f) => Date.parse(f.to) > Date.parse(f.from), { message: '`to` must be after `from`.' })
  .refine((f) => Date.parse(f.to) - Date.parse(f.from) <= MAX_EXPORT_MS,
    { message: `Export at most ${MAX_EXPORT_DAYS} days at a time.` });

/**
 * The name of an item's resource while the row still exists (null once it is gone, or for a kind with
 * no name). Members are named only while they are still members of the row's org.
 */
const RESOURCE_NAME = `case e.resource_type
    when 'site' then (select s.name from app.sites s where s.org_id = e.org_id and s.id::text = e.resource_id)
    when 'recorder' then (select r.name from app.recorders r where r.org_id = e.org_id
      and (r.id::text = e.resource_id or r.public_id = e.resource_id))
    when 'camera' then (select coalesce(c.name, 'Camera ' || c.camera_no) from app.cameras c
      where c.org_id = e.org_id and c.id::text = e.resource_id)
    when 'role' then (select ro.name from app.roles ro where ro.id::text = e.resource_id
      and (ro.org_id is null or ro.org_id = e.org_id))
    when 'group' then (select g.name from app.groups g where g.org_id = e.org_id and g.id::text = e.resource_id)
    when 'user' then (select mu.display_name from app.memberships m join app.users mu on mu.id = m.user_id
      where m.org_id = e.org_id and m.user_id::text = e.resource_id)
  end`;

const COLUMNS = `e.id, e.at, to_char(e.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at_key, e.org_id,
  e.actor_kind, coalesce(e.actor_label, u.display_name) as actor_label, e.action, e.outcome, e.resource_type,
  e.resource_id, ${RESOURCE_NAME} as resource_name, host(e.ip) as ip, e.request_id, e.details`;
const FROM = 'from app.audit_events e left join app.users u on u.id = e.actor_user_id';

/** `like` text with its wildcards taken literally. */
const literal = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const encodeCursor = (row) => Buffer.from(JSON.stringify([row.at_key, row.id])).toString('base64url');
function decodeCursor(cursor) {
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at)) && /^[0-9a-f-]{36}$/.test(id)) return { at, id };
  } catch { /* falls through */ }
  throw invalid('cursor', 'That page link is no longer valid.');
}

/** The where-clauses of the filters, appended to the scope's. */
function filterClauses(filters, params) {
  const add = (sql, value) => { params.push(value); return sql.replaceAll('?', `$${params.length}`); };
  const out = [];
  if (filters.from) out.push(add('e.at >= ?::timestamptz', filters.from));
  if (filters.to) out.push(add('e.at < ?::timestamptz', filters.to));
  if (filters.actor) {
    out.push(add(`(coalesce(e.actor_label, u.display_name) ilike '%' || ? || '%' escape '\\'
      or e.actor_user_id::text = lower(?))`, literal(filters.actor)));
  }
  if (filters.action) out.push(add(`e.action like ? || '%' escape '\\'`, literal(filters.action)));
  if (filters.resource) {
    out.push(add(`(e.resource_id = ? or e.resource_type = ? or e.resource_type || ':' || e.resource_id = ?)`,
      filters.resource));
  }
  if (filters.cursor) {
    const c = decodeCursor(filters.cursor);
    params.push(c.at, c.id);
    out.push(`(e.at, e.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  return out;
}

/** @typedef {{ id: string, at: Date, actor: { kind: string, label: string|null }, action: string,
 *   outcome: string, resource: { type: string, id: string|null, name: string|null }|null, ip: string|null,
 *   details: Record<string, unknown>|null, orgId?: string|null }} AuditItem */

function toItem(row, withOrg) {
  const details = row.details && Object.keys(row.details).length > 0 ? row.details : null;
  return Object.freeze({
    id: row.id, at: row.at, actor: Object.freeze({ kind: row.actor_kind, label: row.actor_label ?? null }),
    action: row.action, outcome: row.outcome,
    resource: row.resource_type
      ? Object.freeze({ type: row.resource_type, id: row.resource_id ?? null, name: row.resource_name ?? null }) : null,
    ip: row.ip ?? null, details, ...(withOrg ? { orgId: row.org_id ?? null } : {}),
  });
}

/**
 * One page of the log within a scope (already-built where-clauses over e = audit_events).
 * @returns {Promise<{ items: AuditItem[], nextCursor: string|null, rows: Record<string, any>[] }>}
 */
async function readPage(q, scope, scopeParams, filters, { withOrg = false } = {}) {
  const params = [...scopeParams];
  const where = [...scope, ...filterClauses(filters, params)];
  const limit = filters.limit ?? DEFAULT_LIMIT;
  params.push(limit + 1);
  const { rows } = await q.query(`select ${COLUMNS} ${FROM} where ${where.join(' and ')}
    order by e.at desc, e.id desc limit $${params.length}`, params);
  const page = rows.slice(0, limit);
  return {
    items: Object.freeze(page.map((r) => toItem(r, withOrg))),
    nextCursor: rows.length > limit ? encodeCursor(page.at(-1)) : null,
    rows: page,
  };
}

/**
 * The platform log: platform-visible rows of every org (orgIds null), or of the given orgs, plus the customer
 * orgs of those listed in withChildren (a staff scope entry with include_children). Only a listed org's
 * children count: withChildren alone opens nothing. Run it inside system('platform-console') after
 * requirePlatform(actor, 'platform.audit.read').
 * @param {import('../db/tx.js').Queryable} q
 * @param {{ orgIds: string[]|null, withChildren?: string[] }} scope  orgIds: the staff member's orgs, null = all
 * @param {Record<string, unknown>} input  as the org log, plus nothing else
 * @returns {Promise<{ items: AuditItem[], nextCursor: string|null }>}
 */
export async function readPlatformAudit(q, { orgIds, withChildren = [] }, input) {
  const filters = parseInput(filtersSchema, input ?? {});
  if (orgIds === null) {
    const { items, nextCursor } = await readPage(q, ['e.platform_visible'], [], filters, { withOrg: true });
    return { items, nextCursor };
  }
  if (!Array.isArray(orgIds) || !Array.isArray(withChildren)) throw new TypeError('platform audit: orgIds and withChildren are lists');
  const parents = withChildren.filter((id) => orgIds.includes(id));
  const scope = ['e.platform_visible', `e.org_id in (select o.id from app.orgs o where o.id = any($1::uuid[])
      or o.parent_org_id = any($2::uuid[]))`];
  const { items, nextCursor } = await readPage(q, scope, [orgIds, parents], filters, { withOrg: true });
  return { items, nextCursor };
}

/** @param {{ db: import('../db/tx.js').Db, audit?: import('./audit.js').Audit }} deps */
export function createAuditLog(deps) {
  if (!deps?.db || typeof deps.db.tenant !== 'function') throw new TypeError('the audit log needs a db with tenant()');
  const orgPage = (actor, filters) => runInOrg(deps, actor, { write: false },
    (q) => readPage(q, ['e.org_id = $1'], [orgIdOf(actor)], filters));

  return Object.freeze({
    /** @returns {Promise<{ items: AuditItem[], nextCursor: string|null }>} */
    async list(actor, input = {}) {
      const filters = parseInput(filtersSchema, input);
      authorize(actor, 'audit.read');
      const { items, nextCursor } = await orgPage(actor, filters);
      return { items, nextCursor };
    },

    /**
     * CSV of [from, to), at most 31 days. The export itself is audited before the first line.
     * @returns {Promise<{ filename: string, lines: AsyncIterable<string> }>}
     */
    async exportCsv(actor, input) {
      const range = parseInput(exportSchema, input ?? {});
      authorize(actor, 'audit.read');
      const denied = checkFeature(actor.snapshot, 'audit.export');
      if (denied) throw fromDeny(denied);
      // In the actor's own org transaction (the insert policy holds it to that org).
      await runInOrg(deps, actor, { write: true }, (q) => deps.audit?.write({ orgId: orgIdOf(actor), action: 'audit.export',
        principal: actor.principal, ip: actor.ctx.ip, requestId: actor.ctx.requestId, details: { from: range.from, to: range.to } }, q));
      const day = (iso) => iso.slice(0, 10).replaceAll('-', '');
      const slug = await runInOrg(deps, actor, { write: false }, async (q) =>
        (await q.query('select slug from app.orgs where id = $1', [orgIdOf(actor)])).rows[0]?.slug ?? 'org');
      return { filename: `audit-${slug}-${day(range.from)}-${day(range.to)}.csv`, lines: exportLines(actor, range) };
    },
  });

  async function* exportLines(actor, range) {
    yield csvLine(CSV_HEADER);
    let cursor;
    do {
      const page = await orgPage(actor, { ...range, limit: EXPORT_PAGE, ...(cursor ? { cursor } : {}) });
      for (const row of page.rows) yield csvLine(csvRow(row));
      cursor = page.nextCursor;
    } while (cursor);
  }
}
