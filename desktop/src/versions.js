/** Whether `a` is a later version than `b` ("1.10.0" is later than "1.9.9"). @param {string} a @param {string} b */
export function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  const at = x.findIndex((n, i) => n !== y[i]);
  return at !== -1 && x[at] > y[at];
}
