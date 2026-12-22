// Read-only collections for the policy catalogues, snapshots and decisions. A frozen Set or Map can still
// be changed through Set.prototype.add.call(...), so these are facades over a private Set or Map: they
// offer the reading half of the API (has, get, size, iteration, forEach) and nothing that writes. The
// mutator names are present and throw, so a caller that tries gets a clear error instead of a silent no-op.

function refuse() {
  throw new TypeError('read-only collection');
}

const MUTATORS = Object.freeze({ add: refuse, set: refuse, delete: refuse, clear: refuse });

/**
 * @template T
 * @param {Iterable<T>} items
 * @returns {ReadonlySet<T>}
 */
export function frozenSet(items) {
  const set = new Set(items);
  const facade = {
    ...MUTATORS,
    has: (value) => set.has(value),
    get size() { return set.size; },
    values: () => set.values(),
    keys: () => set.values(),
    entries: () => set.entries(),
    forEach(fn, thisArg) { set.forEach((value) => fn.call(thisArg, value, value, facade)); },
    [Symbol.iterator]: () => set.values(),
    [Symbol.toStringTag]: 'ReadOnlySet',
  };
  return Object.freeze(facade);
}

/**
 * @template K, V
 * @param {Iterable<[K, V]>} entries
 * @returns {ReadonlyMap<K, V>}
 */
export function frozenMap(entries) {
  const map = new Map(entries);
  const facade = {
    ...MUTATORS,
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    get size() { return map.size; },
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    forEach(fn, thisArg) { map.forEach((value, key) => fn.call(thisArg, value, key, facade)); },
    [Symbol.iterator]: () => map.entries(),
    [Symbol.toStringTag]: 'ReadOnlyMap',
  };
  return Object.freeze(facade);
}

/**
 * Own-property lookup that never returns inherited members such as `constructor` or `__proto__`.
 * @template V
 * @param {Readonly<Record<string, V>>} record
 * @param {unknown} key
 * @returns {V | null}
 */
export function ownValue(record, key) {
  return typeof key === 'string' && Object.hasOwn(record, key) ? record[key] : null;
}
