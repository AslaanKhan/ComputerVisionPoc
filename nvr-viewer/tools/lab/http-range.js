// The one HTTP Range form a video element sends: "bytes=start-end", "bytes=start-" or "bytes=-suffix".
// Several ranges in one request are not offered (the whole file is sent instead).

/**
 * @param {string|undefined} header the Range header
 * @param {number} size the file's size
 * @returns {{ start: number, end: number } | null | 'unsatisfiable'} null means send the whole file
 */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (!Number.isSafeInteger(start) || start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}
