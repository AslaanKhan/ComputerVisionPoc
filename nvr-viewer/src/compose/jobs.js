// The background jobs of Postgres mode (T1.11): each runs on its own timer, never overlapping itself, and
// a failure is logged (its code only) and tried again at the next tick. The jobs do their work through
// their own modules' capabilities; this file only schedules them.
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** How often each job runs. */
export const JOB_EVERY_MS = Object.freeze({
  throttlePrune: DAY,
  challengePrune: HOUR,
  supportExpiry: MIN,
  approvalExpiry: 5 * MIN,
  orgPurge: HOUR,
  closeUnusedAccounts: HOUR,
});

/**
 * @typedef {{ name: string, everyMs: number, run: () => Promise<unknown> }} Job
 */

/**
 * @param {{ jobs: Job[], log?: { warn?: (m: string) => void } }} input
 * @returns {{ start: () => void, stop: () => void, runAll: () => Promise<void> }}
 */
export function createJobs({ jobs, log }) {
  const timers = [];
  const running = new Set();
  const tick = async (job) => {
    if (running.has(job.name)) return;
    running.add(job.name);
    try {
      await job.run();
    } catch (err) {
      log?.warn?.(`job ${job.name} failed: ${err?.code ?? err?.name ?? 'error'}`);
    } finally {
      running.delete(job.name);
    }
  };
  return Object.freeze({
    start() {
      if (timers.length) return;
      for (const job of jobs) {
        const timer = setInterval(() => { tick(job); }, job.everyMs);
        timer.unref?.();
        timers.push(timer);
      }
    },
    stop() { timers.splice(0).forEach(clearInterval); },
    /** Runs every job once now (tests, and the first round after start). */
    runAll: async () => { await Promise.all(jobs.map(tick)); },
  });
}
