// How many videos an org watches at once (limit.concurrentStreams): the player's sockets
// (media-access.js) and kept recordings (kept-video-routes.js) count together.
import { limitOf } from '../tenancy/limits.js';

const orgOf = (context) => context.snap?.org.id ?? null;

export function createStreamSeats() {
  const taken = new Map(); // org id -> videos open now
  return Object.freeze({
    /** @param {import('./context.js').RequestContext} context @returns {boolean} */
    isFull(context) {
      if (context.principal?.kind === 'legacy') return false; // sign-in off: no plan
      const limit = limitOf(context.snap?.entitlements, 'limit.concurrentStreams');
      return limit !== null && (taken.get(orgOf(context)) ?? 0) >= limit;
    },
    /** Takes a place now. @param {import('./context.js').RequestContext} context @returns {() => void} gives it back, once */
    take(context) {
      const org = orgOf(context);
      taken.set(org, (taken.get(org) ?? 0) + 1);
      let isFreed = false;
      return () => {
        if (isFreed) return;
        isFreed = true;
        const left = (taken.get(org) ?? 1) - 1;
        if (left > 0) taken.set(org, left); else taken.delete(org);
      };
    },
  });
}
