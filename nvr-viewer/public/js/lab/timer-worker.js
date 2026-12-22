// Keeps time for a lab page (bg-timers.js). Browsers slow a hidden page's own timers to once a second
// (and further after a few minutes), but not a dedicated worker's: this worker sets the timers and
// posts each one's id back when it is due, and the page's message handler runs at once even when hidden.
// Messages in: { type: 'once' | 'every', id, ms } | { type: 'clear', id }. Messages out: the id that is due.
const timers = new Map(); // id → { handle, repeat }

self.onmessage = ({ data }) => {
  if (!data || !Number.isInteger(data.id)) return;
  const old = timers.get(data.id);
  if (old) {
    if (old.repeat) clearInterval(old.handle); else clearTimeout(old.handle);
    timers.delete(data.id);
  }
  const ms = Math.max(0, Number(data.ms) || 0);
  if (data.type === 'once') {
    timers.set(data.id, { repeat: false, handle: setTimeout(() => { timers.delete(data.id); self.postMessage(data.id); }, ms) });
  } else if (data.type === 'every') {
    timers.set(data.id, { repeat: true, handle: setInterval(() => self.postMessage(data.id), ms) });
  }
};
