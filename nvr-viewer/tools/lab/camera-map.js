// The camera map, as plain data: where each camera's card sits on the board (the puzzle), and where
// each edge of its picture leads ("walk out of the left of Office Entry → you appear in Sales Cabin").
// Saved as /lab-data/camera-map.json on this computer; the lab reads it to follow people later.

export const MAP_FILE = 'camera-map.json';
export const VERSION = 1;

/** The edges of a camera's picture a person can leave by, as the picture shows them. */
export const EDGES = Object.freeze([
  { key: 'left', label: 'Out of the left side' },
  { key: 'right', label: 'Out of the right side' },
  { key: 'far', label: 'Away from the camera (top)' },
  { key: 'near', label: 'Towards the camera (bottom)' },
  { key: 'door', label: 'Through a door in view' },
]);
const EDGE_KEYS = new Set(EDGES.map((e) => e.key));
const KEY = /^[a-f0-9]{8}:\d{1,3}$/;
const MAX_LINKS = 500;
const BOARD = 6000; // card positions are kept within this many pixels

export const cameraKey = (nvrId, cameraNo) => `${nvrId}:${cameraNo}`;

export const emptyMap = () => ({ version: VERSION, cards: {}, links: [] });

const clampPos = (v) => Math.min(BOARD, Math.max(0, Math.round(Number(v) || 0)));

/** A map read from disk, with anything malformed dropped. */
export function sanitizeMap(raw) {
  const map = emptyMap();
  if (!raw || typeof raw !== 'object') return map;
  for (const [key, card] of Object.entries(raw.cards ?? {})) {
    if (KEY.test(key) && card && typeof card === 'object') map.cards[key] = { x: clampPos(card.x), y: clampPos(card.y) };
  }
  const seen = new Set();
  for (const l of Array.isArray(raw.links) ? raw.links.slice(0, MAX_LINKS) : []) {
    if (!l || !KEY.test(l.from) || !KEY.test(l.to) || l.from === l.to || !EDGE_KEYS.has(l.edge)) continue;
    const id = `${l.from}|${l.edge}|${l.to}`;
    if (seen.has(id)) continue;
    seen.add(id);
    map.links.push({ from: l.from, edge: l.edge, to: l.to });
  }
  return map;
}

/** The map with a card moved. */
export const placeCard = (map, key, x, y) => ({ ...map, cards: { ...map.cards, [key]: { x: clampPos(x), y: clampPos(y) } } });

/** Where an edge of a camera leads (a list: one edge can lead to more than one camera). */
export const linksFrom = (map, from, edge) => map.links.filter((l) => l.from === from && l.edge === edge).map((l) => l.to);

/** The map with an edge's destinations set (empty list: leads nowhere known). */
export function setLinks(map, from, edge, tos) {
  const others = map.links.filter((l) => !(l.from === from && l.edge === edge));
  const added = [...new Set(tos)].filter((to) => to && to !== from).map((to) => ({ from, edge, to }));
  return { ...map, links: [...others, ...added] };
}

/**
 * The way back, as a suggestion: if leaving A by its left leads to B, then B leads back to A by some
 * edge of B. Returns links into `key` that have no link going back, so the page can ask for that edge.
 */
export function missingReturns(map, key) {
  return map.links.filter((l) => l.to === key && !map.links.some((b) => b.from === key && b.to === l.from)).map((l) => l.from);
}
