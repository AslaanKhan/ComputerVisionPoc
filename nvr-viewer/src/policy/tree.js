// The resource tree of one org (org -> site -> recorder -> camera), as held in a policy snapshot. It turns
// a ResourceRef into the path of nodes from the org down, so that a grant on any node of the path applies
// (inheritance is "the grant's node is an ancestor-or-self of the resource"). Pure; built once per snapshot.

/** @typedef {'org'|'site'|'recorder'|'camera'} NodeType */
/** @typedef {Readonly<{ type: NodeType, id: string }>} TreeNode */
/**
 * @typedef {{ type: NodeType, orgId: string, siteId?: string, recorderId?: string, cameraId?: string,
 *   cameraNo?: number }} ResourceRef  recorderId may be the recorder's uuid or its 8-hex public id.
 */
/**
 * @typedef {{ orgId: string, sites?: { id: string }[],
 *   recorders?: { id: string, publicId?: string, siteId: string }[],
 *   cameras?: { id: string, recorderId: string, cameraNo: number }[] }} TreeInput
 */
/** @typedef {{ orgId: string, pathOf(ref: ResourceRef|null|undefined): readonly TreeNode[] | null }} ResourceTree */

const node = (type, id) => Object.freeze({ type, id });

/**
 * @param {TreeInput} input
 * @returns {ResourceTree}
 */
export function buildTree({ orgId, sites = [], recorders = [], cameras = [] }) {
  if (typeof orgId !== 'string' || orgId === '') throw new TypeError('tree: orgId is required');
  const orgPath = Object.freeze([node('org', orgId)]);
  const sitePaths = new Map(sites.map((s) => [s.id, Object.freeze([...orgPath, node('site', s.id)])]));

  const recorderPaths = new Map();
  const recorderByPublicId = new Map();
  for (const r of recorders) {
    const parent = sitePaths.get(r.siteId);
    if (!parent) throw new Error(`tree: recorder ${r.id} names unknown site ${r.siteId}`);
    recorderPaths.set(r.id, Object.freeze([...parent, node('recorder', r.id)]));
    if (r.publicId) recorderByPublicId.set(r.publicId, r.id);
  }

  const cameraPaths = new Map();
  const cameraByNo = new Map();
  for (const c of cameras) {
    const parent = recorderPaths.get(c.recorderId);
    if (!parent) throw new Error(`tree: camera ${c.id} names unknown recorder ${c.recorderId}`);
    cameraPaths.set(c.id, Object.freeze([...parent, node('camera', c.id)]));
    cameraByNo.set(`${c.recorderId}#${c.cameraNo}`, c.id);
  }

  const recorderUuid = (id) => (recorderPaths.has(id) ? id : recorderByPublicId.get(id));

  function cameraPath(ref) {
    const recId = ref.recorderId === undefined ? undefined : recorderUuid(ref.recorderId);
    if (ref.recorderId !== undefined && !recId) return null;
    const camId = ref.cameraId ?? (recId && ref.cameraNo !== undefined ? cameraByNo.get(`${recId}#${ref.cameraNo}`) : undefined);
    const path = camId === undefined ? undefined : cameraPaths.get(camId);
    if (!path) return null;
    return recId && path[path.length - 2].id !== recId ? null : path;
  }

  function lookup(ref) {
    switch (ref.type) {
      case 'org': return orgPath;
      case 'site': return sitePaths.get(ref.siteId) ?? null;
      case 'recorder': return recorderPaths.get(recorderUuid(ref.recorderId)) ?? null;
      case 'camera': return cameraPath(ref);
      default: return null;
    }
  }

  return Object.freeze({
    orgId,
    pathOf(ref) {
      if (!ref || ref.orgId !== orgId) return null;
      const path = lookup(ref);
      // A ref that names a site must agree with the path it resolves to.
      if (!path || (ref.siteId !== undefined && path[1]?.id !== ref.siteId)) return null;
      return path;
    },
  });
}

/**
 * Is `target` one of the nodes on `path` (ancestor-or-self of the resource)?
 * @param {readonly TreeNode[]} path
 * @param {{ type: string, id: string } | null | undefined} target
 * @returns {boolean}
 */
export function isOnPath(path, target) {
  return Boolean(target) && path.some((n) => n.type === target.type && n.id === target.id);
}
