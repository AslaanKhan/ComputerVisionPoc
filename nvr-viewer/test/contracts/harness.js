// Shared plumbing of the repository contract suites. A factory makes one empty storage place (a
// temp folder for JSON; a fresh database for Postgres later) and opens repositories on it.

/**
 * @typedef {{ now?: () => string }} OpenOptions  a fixed clock, for repositories that stamp times
 * @typedef {{ open: (opts?: OpenOptions) => Promise<any>, close: () => Promise<void> }} Storage
 * @typedef {() => Promise<Storage>} RepoFactory
 */

/**
 * Runs `fn` with a repository on fresh storage; `reopen` opens another one on the same storage
 * (the app restarting). The storage is always closed afterwards.
 * @param {RepoFactory} factory
 * @param {(ctx: { repo: any, reopen: (opts?: OpenOptions) => Promise<any> }) => Promise<void>} fn
 * @param {OpenOptions} [opts]
 */
export async function withRepo(factory, fn, opts) {
  const storage = await factory();
  try {
    const repo = await storage.open(opts);
    await fn({ repo, reopen: (again = opts) => storage.open(again) });
  } finally {
    await storage.close();
  }
}

/** A clock that answers the given ISO times in turn, then keeps the last. */
export function steppingClock(...times) {
  let i = 0;
  return () => times[Math.min(i++, times.length - 1)];
}
