// "Shared with me" (spec §12.9 GET /api/me/shared): what other orgs share with the signed-in person, by
// org, with each recorder and its camera numbers. The cross-org read is app.shared_with_me() (migration
// 0017), which answers only for the user of the transaction. Nothing for an API key, a guest link or a
// support session: those act in one org and are not "me".

/**
 * @typedef {{ org: { id: string, name: string },
 *   recorders: { id: string, name: string, cameras: number[] }[] }} SharedOrg
 *   recorders[].id: the recorder's public id; cameras: the numbers of its cameras the app knows (all of
 *   them for a site or recorder share, the one camera for a camera share)
 */

/** Groups the function's rows by org, then recorder. @returns {SharedOrg[]} */
function grouped(rows) {
  const orgs = new Map();
  for (const r of rows) {
    const org = orgs.get(r.org_id) ?? { org: { id: r.org_id, name: r.org_name }, recorders: new Map() };
    orgs.set(r.org_id, org);
    const rec = org.recorders.get(r.recorder_public_id) ?? { id: r.recorder_public_id, name: r.recorder_name, cameras: new Set() };
    org.recorders.set(r.recorder_public_id, rec);
    if (r.camera_no !== null) rec.cameras.add(r.camera_no);
  }
  const byName = (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  return [...orgs.values()].map(({ org, recorders }) => Object.freeze({
    org: Object.freeze(org),
    recorders: Object.freeze([...recorders.values()].map((rec) => Object.freeze({
      id: rec.id, name: rec.name, cameras: Object.freeze([...rec.cameras].sort((a, b) => a - b)),
    })).sort(byName)),
  })).sort((a, b) => byName(a.org, b.org));
}

/** @param {{ db: import('../db/tx.js').Db }} deps */
export function createSharedWithMe({ db }) {
  if (!db?.tenant) throw new TypeError('shared-with-me needs db');
  return Object.freeze({
    /**
     * @param {{ principal: { kind: string, userId?: string, support?: unknown } }} actor
     * @returns {Promise<readonly SharedOrg[]>}
     */
    async list(actor) {
      const { principal } = actor;
      if (principal?.kind !== 'user' || principal.support || !principal.userId) return Object.freeze([]);
      const rows = await db.tenant({ userId: principal.userId, orgIds: [], writeOrgId: null },
        async (q) => (await q.query('select * from app.shared_with_me()')).rows);
      return Object.freeze(grouped(rows));
    },
  });
}
