// How long a recorder is left alone after it refused a login. Each wrong try counts at the recorder and
// several in a row lock its user, so a check that repeats by itself must slow down quickly.

const FIRST_MS = 60_000;
const GROWS_BY = 5;
const LONGEST_MS = 30 * 60_000;

/**
 * 1 minute after the first refusal, then 5, then 25, then 30 each time.
 * @param {number} refusals  refusals in a row, 1 for the first
 * @param {number} [firstMs]
 * @returns {number} milliseconds
 */
export const authPauseMs = (refusals, firstMs = FIRST_MS) => Math.min(firstMs * GROWS_BY ** Math.max(0, refusals - 1), Math.max(firstMs, LONGEST_MS));
