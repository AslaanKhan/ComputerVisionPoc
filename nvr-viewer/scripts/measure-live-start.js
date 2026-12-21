#!/usr/bin/env node
// Measures how long live video takes to start through a running NVR Viewer, the way a browser
// tile asks for it: the /media WebSocket, go2rtc's codecs message, its init segment and the
// first video segment. Read only: it watches a stream, it changes nothing.
//
//   node scripts/measure-live-start.js <app url> <stream name> [times=5] [gap seconds=5]
//   node scripts/measure-live-start.js http://127.0.0.1:8787 nvr_0a1b2c3d_102 5 40
//
// Stream names are in the app's camera list (/api/nvrs/<id>/cameras: main.stream / sub.stream).
// A gap longer than NVR_APP_WARM_SECS (30 s by default) measures cold starts; a shorter one
// measures starts of a stream the app kept running.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { clientTextFrame, createFrameWatcher } from '../src/media/ws-frames.js';
import { KEEPER_CODECS } from '../src/media/warm-keeper.js';
import { spread } from '../src/media/live-stats.js';

const GIVE_UP_MS = 30_000;
/** How long each start keeps watching after its first video, like a short look at a tile. */
const WATCH_MS = 1_000;

/** One start: resolves with { answerMs, codecsMs, initMs, videoMs } or rejects. */
export function measureOnce(appUrl, stream) {
  const url = new URL(appUrl);
  const base = url.pathname.replace(/\/$/, '');
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    const marks = {};
    let binaries = 0;
    const socket = net.connect(Number(url.port) || 80, url.hostname);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`no video within ${GIVE_UP_MS / 1000} s`)); }, GIVE_UP_MS);
    const watch = createFrameWatcher({
      onStatus: (status) => {
        if (status !== 101) { clearTimeout(timer); socket.destroy(); reject(new Error(`the app answered ${status}`)); return; }
        marks.answerMs = ms();
        socket.write(clientTextFrame(JSON.stringify({ type: 'mse', value: KEEPER_CODECS })));
      },
      onFrame: (opcode) => {
        if (opcode === 1 && marks.codecsMs === undefined) marks.codecsMs = ms();
        if (opcode !== 2) return;
        binaries += 1;
        if (binaries === 1) marks.initMs = ms();
        if (binaries === 2) {
          marks.videoMs = ms();
          clearTimeout(timer);
          setTimeout(() => { socket.destroy(); resolve(marks); }, WATCH_MS);
        }
      },
    });
    socket.on('connect', () => socket.write([
      `GET ${base}/media/api/ws?src=${encodeURIComponent(stream)} HTTP/1.1`, `Host: ${url.host}`,
      'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, '', '',
    ].join('\r\n')));
    socket.on('data', watch);
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function main() {
  const [appUrl, stream, timesArg = '5', gapArg = '5'] = process.argv.slice(2);
  if (!appUrl || !/^nvr_[a-f0-9]{8}_\d{3,5}$/.test(stream ?? '')) {
    process.stderr.write('Usage: node scripts/measure-live-start.js <app url> <stream name> [times] [gap seconds]\n');
    process.exit(2);
  }
  const times = Math.min(50, Math.max(1, Number(timesArg) || 5));
  const gapMs = Math.max(0, Number(gapArg) || 0) * 1000;
  const videos = [];
  for (let i = 1; i <= times; i += 1) {
    try {
      const m = await measureOnce(appUrl, stream);
      videos.push(m.videoMs);
      process.stdout.write(`${i}: first video ${m.videoMs} ms (answer ${m.answerMs}, codecs ${m.codecsMs}, init ${m.initMs})\n`);
    } catch (err) {
      process.stdout.write(`${i}: ${err.message}\n`);
    }
    if (i < times) await delay(gapMs);
  }
  const s = spread(videos);
  process.stdout.write(s ? `median ${s.median} ms, p90 ${s.p90} ms over ${videos.length} starts\n` : 'no start got video\n');
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) main();
