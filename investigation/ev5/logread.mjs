// Read-only: recorder uptime + clock + the recorder's own log for a time window, one login.
// Calls (all observed earlier today): magicBox.getUpTime, global.getCurrentTime,
// log.startFind / log.doSeekFind / log.stopFind, global.logout. Credentials from env only.
// Usage: node logread.mjs "<start>" "<end>" <outfile>
import fs from 'node:fs';
import { connectDirect } from '../../nvr-viewer/src/cpplus/session.js';
const [start, end, outFile] = process.argv.slice(2);
const lines = [];
const out = (s) => { lines.push(s); };
const s = await connectDirect({ host: '192.168.1.5', port: 25001, timeoutMs: 10000 });
try { await s.login(process.env.CPPLUS_USER, process.env.CPPLUS_PASS); }
catch (e) { console.log('login failed', e.message, 'triesLeft', s.triesLeft); s.close(); process.exit(1); }
console.log(`login ok triesLeft=${s.triesLeft} pc=${new Date().toISOString()}`);
try {
  if (s.triesLeft !== null && s.triesLeft < 3) throw new Error('ABORT tries < 3');
  const up = await s.rpc('magicBox.getUpTime', null).catch((e) => ({ err: e.message }));
  const now = await s.rpc('global.getCurrentTime', null).catch((e) => ({ err: e.message }));
  console.log(`uptime=${JSON.stringify(up.params ?? up)} clock=${JSON.stringify(now.params ?? now)}`);
  out(`# pc=${new Date().toISOString()} uptime=${JSON.stringify(up.params ?? up)} clock=${JSON.stringify(now.params ?? now)}`);
  const st = await s.rpc('log.startFind', { condition: { StartTime: start, EndTime: end, Translate: true, Order: 'Ascent' } });
  const token = st?.params?.token;
  if (token === undefined) throw new Error(`startFind failed ${JSON.stringify(st).slice(0, 200)}`);
  let total = 0;
  for (let offset = 0; offset < 10000; offset += 100) {
    const page = await s.rpc('log.doSeekFind', { token, offset, count: 100 });
    const items = page?.params?.items ?? [];
    total += items.length;
    for (const it of items) out(`${it.Time} | ${it.Type} | ${JSON.stringify(it.Detail ?? it.Data ?? '')}${it.User ? ` | user=${it.User}` : ''}`);
    if (items.length < 100) break;
  }
  await s.rpc('log.stopFind', { token }).catch(() => {});
  console.log(`log entries: ${total}`);
} finally {
  await s.rpc('global.logout', null).catch(() => {});
  s.close();
  fs.writeFileSync(outFile, lines.join('\n') + '\n');
}
