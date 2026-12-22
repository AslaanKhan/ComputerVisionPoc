// The audit log (spec §12.3, §12.4, §12.9). The services authorise themselves; the access declarations
// here are what access.js checks first.
//   GET /api/orgs/:org/audit?from&to&actor&action&resource&cursor&limit
//       -> {items: [{id, at, actor: {kind, label}, action, outcome, resource, ip, details}], nextCursor}  audit.read
//   GET /api/orgs/:org/audit/export?from&to -> text/csv download, at most 31 days       audit.read + audit.export
//   GET /api/platform/audit?…  -> as the org log, platform-visible rows of the staff member's orgs   platform.audit.read
// `to` is exclusive (the UI sends the day after its To day). The UI knows two outcomes, so a refusal
// ('denied' in the log) is answered as 'failure'. Empty query parameters are left out (the form sends them).
import { ok } from './http-utils.js';
import { PLATFORM } from './resolvers.js';
import { actorOf, answering, orgRoute } from './tenancy-route-kit.js';
import { onOrg, orgPath, pathOf } from './org-route-kit.js';

/** The query string as service input, without empty values. */
const filtersOf = (url) => Object.fromEntries([...url.searchParams].filter(([, v]) => v !== ''));

/** A page as the UI contract has it. */
const forUi = (page) => ({
  ...page,
  items: page.items.map((item) => (item.outcome === 'denied' ? { ...item, outcome: 'failure' } : item)),
});

/** Streams the CSV lines; headers go out only once the service has accepted the request. */
async function sendCsv(res, { filename, lines }) {
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  try {
    for await (const line of lines) {
      if (!res.write(line)) await new Promise((resolve) => { res.once('drain', resolve); });
    }
    res.end();
  } catch (err) {
    res.destroy(); // a half file must not look complete
    throw err;
  }
}

/**
 * @param {{ auditLog: ReturnType<typeof import('../audit/query.js').createAuditLog>,
 *   platformAudit?: { list: (actor: object, filters: Record<string, unknown>) => Promise<{ items: object[], nextCursor: string|null }> } }} deps
 *   platformAudit: src/platform/platform-audit.js (it holds the platform-console capability); without it
 *   the platform route is not offered
 * @returns {import('./http-utils.js').Route[]}
 */
export function auditRoutes({ auditLog, platformAudit }) {
  const routes = [
    { method: 'GET', pattern: orgPath('/audit'), access: onOrg('audit.read'),
      handler: orgRoute(async ({ res, url, context }) => ok(res, forUi(await auditLog.list(actorOf(context), filtersOf(url))))) },
    { method: 'GET', pattern: orgPath('/audit/export'), access: Object.freeze({ ...onOrg('audit.read'), feature: 'audit.export' }),
      handler: orgRoute(async ({ res, url, context }) => sendCsv(res, await auditLog.exportCsv(actorOf(context), filtersOf(url)))) },
  ];
  if (!platformAudit) return routes;
  return [...routes, {
    method: 'GET', pattern: pathOf('/api/platform/audit'), access: Object.freeze({ perm: 'platform.audit.read', resource: PLATFORM }),
    handler: answering(async ({ res, url, context }) => ok(res, forUi(await platformAudit.list(
      { principal: context.principal, ctx: context.policyCtx }, filtersOf(url))))),
  }];
}
