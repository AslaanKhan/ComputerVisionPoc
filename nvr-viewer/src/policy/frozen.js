// Read-only collections for the policy catalogues and decisions. Object.freeze does not stop
// Set#add or Map#set, so the mutators are shadowed on the instance before it is frozen.

function refuse() {
  throw new TypeError('read-only collection');
}

/**
 * @template T
 * @param {Iterable<T>} items
 * @returns {ReadonlySet<T>}
 */
export function frozenSet(items) {
  const set = new Set(items);
  set.add = refuse;
  set.delete = refuse;
  set.clear = refuse;
  return Object.freeze(set);
}

/**
 * @template K, V
 * @param {Iterable<[K, V]>} entries
 * @returns {ReadonlyMap<K, V>}
 */
export function frozenMap(entries) {
  const map = new Map(entries);
  map.set = refuse;
  map.delete = refuse;
  map.clear = refuse;
  return Object.freeze(map);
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
