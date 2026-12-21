/** Minimal leveled logger writing to stdout/stderr (no console.* in app code), plus an
 * in-memory ring buffer so the app can show recent logs and simple diagnostics. */

const MAX_ENTRIES = 1000;
/** @typedef {{ ts: number, level: 'INFO'|'WARN'|'ERROR', message: string }} LogEntry */
/** @type {LogEntry[]} newest at the end */
const buffer = [];

const record = (level, message) => {
  buffer.push({ ts: Date.now(), level, message });
  if (buffer.length > MAX_ENTRIES) buffer.shift();
};

const write = (stream, level, message) => {
  stream.write(`${new Date().toISOString()} ${level.padEnd(5)} ${message}\n`);
  record(level, message);
};

export const logger = Object.freeze({
  info: (message) => write(process.stdout, 'INFO', message),
  warn: (message) => write(process.stderr, 'WARN', message),
  error: (message) => write(process.stderr, 'ERROR', message),
});

const LEVELS = new Set(['INFO', 'WARN', 'ERROR']);

/** Read-only view over the captured logs, for the diagnostics API. */
export const logStore = Object.freeze({
  /**
   * Recent entries, newest first, after filtering.
   * @param {{ level?: string, q?: string, limit?: number }} [opts]
   * @returns {LogEntry[]}
   */
  recent({ level, q, limit = 200 } = {}) {
    const wantLevel = level && LEVELS.has(level.toUpperCase()) ? level.toUpperCase() : null;
    const needle = q ? q.toLowerCase() : null;
    const out = [];
    for (let i = buffer.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const entry = buffer[i];
      if (wantLevel && entry.level !== wantLevel) continue;
      if (needle && !entry.message.toLowerCase().includes(needle)) continue;
      out.push(entry);
    }
    return out;
  },

  /**
   * Quick insights derived from the log buffer.
   * @returns {{ total: number, counts: Record<string, number>, errorsLastHour: number,
   *   autoConnects: number, recentErrors: LogEntry[], since: number|null }}
   */
  stats() {
    const hourAgo = Date.now() - 3_600_000;
    const counts = { INFO: 0, WARN: 0, ERROR: 0 };
    let errorsLastHour = 0;
    let autoConnects = 0;
    const recentErrors = [];
    for (const entry of buffer) {
      counts[entry.level] += 1;
      if (entry.level === 'ERROR' && entry.ts >= hourAgo) errorsLastHour += 1;
      if (/registered and logged in/i.test(entry.message)) autoConnects += 1;
    }
    for (let i = buffer.length - 1; i >= 0 && recentErrors.length < 5; i -= 1) {
      if (buffer[i].level === 'ERROR') recentErrors.push(buffer[i]);
    }
    return {
      total: buffer.length,
      counts,
      errorsLastHour,
      autoConnects,
      recentErrors,
      since: buffer.length ? buffer[0].ts : null,
    };
  },
});
