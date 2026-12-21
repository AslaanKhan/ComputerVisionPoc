// Read-only recorder health (same calls as investigation/ev5/logread.mjs): login + tries left,
// uptime, clock, the recorder's log for a window, logout. Credentials from NVR_USER/NVR_PASS
// only; nothing secret is printed. Usage: node health.mjs "<start>" "<end>"
import { connectDirect } from 'file:///C:/Users/arsla/Desktop/New%20folder/nvr-viewer/src/cpplus/session.js';

const [start, end] = process.argv.slice(2);
const quiet = { info() {}, warn() {}, error() {} };
const s = await connectDirect({ host: '192.168.1.5', port: 25001, timeoutMs: 10000, logger: quiet });
try {
  await s.login(process.env.NVR_USER, process.env.NVR_PASS);
} catch (e) {
  process.stdout.write(`LOGIN FAILED: ${e.message} triesLeft=${s.triesLeft}\n`);
  s.close();
  process.exit(1);
}
process.stdout.write(`login OK triesLeft=${s.triesLeft} pc=${new Date().toISOString()}\n`);
try {
  if (s.triesLeft !== null && s.triesLeft < 3) throw new Error('ABORT: tries left < 3');
  const up = await s.rpc('magicBox.getUpTime', null).catch((e) => ({ err: e.message }));
  const now = await s.rpc('global.getCurrentTime', null).catch((e) => ({ err: e.message }));
  process.stdout.write(`uptime=${JSON.stringify(up.params ?? up)} clock=${JSON.stringify(now.params ?? now)}\n`);
  if (start && end) {
    const st = await s.rpc('log.startFind', { condition: { StartTime: start, EndTime: end, Translate: true, Order: 'Ascent' } });
    const token = st?.params?.token;
    if (token === undefined) throw new Error(`startFind failed ${JSON.stringify(st).slice(0, 200)}`);
    let total = 0;
    for (let offset = 0; offset < 5000; offset += 100) {
      const page = await s.rpc('log.doSeekFind', { token, offset, count: 100 });
      const items = page?.params?.items ?? [];
      total += items.length;
      for (const it of items) process.stdout.write(`LOG ${it.Time} | ${it.Type} | ${JSON.stringify(it.Detail ?? it.Data ?? '').slice(0, 160)}\n`);
      if (items.length < 100) break;
    }
    await s.rpc('log.stopFind', { token }).catch(() => {});
    process.stdout.write(`log entries: ${total}\n`);
  }
} finally {
  await s.rpc('global.logout', null).catch(() => {});
  s.close();
}
