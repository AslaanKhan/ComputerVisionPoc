// Fair turns at the one detection worker. Several labs on one page (the panel lab, unattended
// runners) share one worker and its models; the worker must never get two jobs at once. Each lab
// asks for a turn when it has something to look at, plans its look when the turn comes (so the look
// uses the newest frame), and gives the turn back. Turns are handed out first come, first served;
// since a lab holds at most one ticket and asks again only after its turn, that is round-robin.
// A short rest between turns leaves the graphics card time to decode and show the video.

/**
 * @param {{ gapMs?: number, now?: () => number, setTimer?: (fn: () => void, ms: number) => unknown }} [options]
 */
export function createTurns({ gapMs = 80, now = () => performance.now(), setTimer = (fn, ms) => setTimeout(fn, ms) } = {}) {
  let queue = [];
  let holder = null;
  let freeAt = 0;
  let timer = false;

  function grantNext() {
    if (holder || !queue.length || timer) return;
    const wait = freeAt - now();
    if (wait > 0) {
      timer = true;
      setTimer(() => { timer = false; grantNext(); }, wait);
      return;
    }
    [holder, ...queue] = queue;
    holder.grant();
  }

  /**
   * Asks for a turn.
   * @returns {{ granted: Promise<void>, release: () => void }} release gives the turn back (or, while
   *   still waiting, gives up the ticket); calling it more than once does nothing
   */
  function request() {
    let grant;
    const granted = new Promise((resolve) => { grant = resolve; });
    const ticket = { grant, done: false };
    queue = [...queue, ticket];
    const release = () => {
      if (ticket.done) return;
      ticket.done = true;
      if (holder === ticket) {
        holder = null;
        freeAt = now() + gapMs;
      } else {
        queue = queue.filter((t) => t !== ticket);
      }
      grantNext();
    };
    grantNext();
    return { granted, release };
  }

  return Object.freeze({ request, waiting: () => queue.length, busy: () => Boolean(holder) });
}
