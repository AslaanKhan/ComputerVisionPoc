// The `requires` graph between features, as pure functions over any catalogue-shaped record
// ({ key: { requires: string[] } }). The catalogue and the plans run these checks when they load, so a
// bad link fails at startup, never at runtime.

/** @typedef {Readonly<Record<string, { requires: readonly string[] }>>} RequiresGraph */

/**
 * Every key reachable from `start` through `next`, breadth-first, without `start`. Deterministic: the
 * order follows the order of the edges.
 * @param {string} start
 * @param {(key: string) => readonly string[]} next
 * @returns {string[]}
 */
export function reachable(start, next) {
  const seen = new Set([start]);
  const order = [];
  const queue = [start];
  while (queue.length > 0) {
    for (const k of next(queue.shift())) {
      if (seen.has(k)) continue;
      seen.add(k);
      order.push(k);
      queue.push(k);
    }
  }
  return order;
}

function findCycle(graph) {
  const state = new Map();
  const visit = (key, trail) => {
    if (state.get(key) === 'done') return null;
    if (state.get(key) === 'open') return [...trail.slice(trail.indexOf(key)), key];
    state.set(key, 'open');
    for (const r of graph[key].requires) {
      const cycle = visit(r, [...trail, key]);
      if (cycle) return cycle;
    }
    state.set(key, 'done');
    return null;
  };
  for (const key of Object.keys(graph)) {
    const cycle = visit(key, []);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Throws unless every `requires` key exists and there are no cycles.
 * @param {RequiresGraph} graph
 */
export function assertRequiresGraph(graph) {
  for (const [key, f] of Object.entries(graph)) {
    for (const r of f.requires) {
      if (!Object.hasOwn(graph, r)) throw new Error(`feature catalogue: ${key} requires unknown feature ${r}`);
    }
  }
  const cycle = findCycle(graph);
  if (cycle) throw new Error(`feature catalogue: requires cycle: ${cycle.join(' -> ')}`);
}

/**
 * The switches that are on while something they require is off, as [key, missing] pairs.
 * @param {ReadonlyMap<string, boolean | { enabled: boolean }>} values
 * @param {RequiresGraph} graph
 * @returns {[string, string][]}
 */
export function unmetRequires(values, graph) {
  const isOn = (k) => {
    const v = values.get(k);
    return v === true || v?.enabled === true;
  };
  const unmet = [];
  for (const [key, f] of Object.entries(graph)) {
    if (!isOn(key)) continue;
    for (const r of f.requires) if (!isOn(r)) unmet.push([key, r]);
  }
  return unmet;
}
