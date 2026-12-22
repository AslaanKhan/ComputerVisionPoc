// The resource tree of one org (org -> site -> recorder -> camera), as held in a policy snapshot. It turns
// a ResourceRef into the path of nodes from the org down, so that a grant on any node of the path applies
// (inheritance is "the grant's node is an ancestor-or-self of the resource"). Pure; built once per snapshot.
//
// A saved clip or an evidence pack is a leaf under the camera it was taken from: the snapshot does not
// list them, so the ref names that camera (recorderId + cameraNo, or cameraId) and the item's id. Rights on
// the camera or above reach the item; a clip or evidence guest link reaches that one item only.

/** @typedef {'org'|'site'|'recorder'|'camera'|'clip'|'evidence'} NodeType */
/** @typedef {Readonly<{ type: NodeType, id: string }>} TreeNode */
/**
 * @typedef {{ type: NodeType, orgId: string, siteId?: string, recorderId?: string, cameraId?: string,
 *   cameraNo?: number, clipId?: string, evidenceId?: string }} ResourceRef  recorderId may be the recorder's
 *   uuid or its 8-hex public id. clip: clipId + its camera; evidence: evidenceId + its camera.
 */
/**
 * @typedef {{ orgId: string, sites?: { id: string, timeZone?: string|null }[],
 *   recorders?: { id: string, publicId?: string, siteId: string }[],
 *   cameras?: { id: string, recorderId: string, cameraNo: number }[] }} TreeInput
 */
/**
 * @typedef {{ orgId: string, pathOf(ref: ResourceRef|null|undefined): readonly TreeNode[] | null,
 *   sites: readonly Readonly<{ id: string, timeZone: string|null }>[],
 *   recorders: readonly Readonly<{ id: string, publicId?: string, siteId: string }>[],
 *   cameras: readonly Readonly<{ id: string, recorderId: string, cameraNo: number }>[] }} ResourceTree
 *   recorders, cameras: every one in the org, for listings (the capability document); sites: each one's IANA
 *   time zone, the clock its recorders keep (the playback window is read on it).
 */

const node = (type, id) => Object.freeze({ type, id });

/** The id field of each item kind (a leaf under its camera). */
const ITEM_ID = Object.freeze({ clip: 'clipId', evidence: 'evidenceId' });
const MAX_ITEM_ID = 200;
const itemIdOf = (ref) => {
  const id = ref[ITEM_ID[ref.type]];
  return typeof id === 'string' && id !== '' && id.length <= MAX_ITEM_ID ? id : null;
};

// Each recorder's path, under its site; and its public id -> uuid.
function indexRecorders(sitePaths, recorders) {
  const paths = new Map();
  const byPublicId = new Map();
  for (const r of recorders) {
    const parent = sitePaths.get(r.siteId);
    if (!parent) throw new Error(`tree: recorder ${r.id} names unknown site ${r.siteId}`);
    paths.set(r.id, Object.freeze([...parent, node('recorder', r.id)]));
    if (r.publicId) byPublicId.set(r.publicId, r.id);
  }
  return { paths, byPublicId };
}

// Each camera's path, under its recorder; and "recorderId#cameraNo" -> camera id.
function indexCameras(recorderPaths, cameras) {
  const paths = new Map();
  const byNo = new Map();
  for (const c of cameras) {
    const parent = recorderPaths.get(c.recorderId);
    if (!parent) throw new Error(`tree: camera ${c.id} names unknown recorder ${c.recorderId}`);
    paths.set(c.id, Object.freeze([...parent, node('camera', c.id)]));
    byNo.set(`${c.recorderId}#${c.cameraNo}`, c.id);
  }
  return { paths, byNo };
}

/**
 * @param {TreeInput} input
 * @returns {ResourceTree}
 */
export function buildTree({ orgId, sites = [], recorders = [], cameras = [] }) {
  if (typeof orgId !== 'string' || orgId === '') throw new TypeError('tree: orgId is required');
  const orgPath = Object.freeze([node('org', orgId)]);
  const sitePaths = new Map(sites.map((s) => [s.id, Object.freeze([...orgPath, node('site', s.id)])]));
  const recs = indexRecorders(sitePaths, recorders);
  const cams = indexCameras(recs.paths, cameras);
  const recorderUuid = (id) => (recs.paths.has(id) ? id : recs.byPublicId.get(id));

  function cameraPath(ref) {
    const recId = ref.recorderId === undefined ? undefined : recorderUuid(ref.recorderId);
    if (ref.recorderId !== undefined && !recId) return null;
    const camId = ref.cameraId ?? (recId && ref.cameraNo !== undefined ? cams.byNo.get(`${recId}#${ref.cameraNo}`) : undefined);
    const path = camId === undefined ? undefined : cams.paths.get(camId);
    if (!path) return null;
    return recId && path[path.length - 2].id !== recId ? null : path;
  }

  // An item: its camera's path, then the item itself.
  function itemPath(ref) {
    const id = itemIdOf(ref);
    const camera = id === null ? null : cameraPath(ref);
    return camera ? Object.freeze([...camera, node(ref.type, id)]) : null;
  }

  function lookup(ref) {
    switch (ref.type) {
      case 'org': return orgPath;
      case 'site': return sitePaths.get(ref.siteId) ?? null;
      case 'recorder': return recs.paths.get(recorderUuid(ref.recorderId)) ?? null;
      case 'camera': return cameraPath(ref);
      case 'clip':
      case 'evidence': return itemPath(ref);
      default: return null;
    }
  }

  return Object.freeze({
    orgId,
    sites: Object.freeze(sites.map((s) => Object.freeze({ id: s.id, timeZone: s.timeZone ?? null }))),
    recorders: Object.freeze(recorders.map((r) => Object.freeze({ id: r.id, publicId: r.publicId, siteId: r.siteId }))),
    cameras: Object.freeze(cameras.map((c) => Object.freeze({ id: c.id, recorderId: c.recorderId, cameraNo: c.cameraNo }))),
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
