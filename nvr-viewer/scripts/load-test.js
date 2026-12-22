#!/usr/bin/env node
// Load test: N viewers × M cameras of live video through a running NVR Viewer, plus some
// recordings API traffic, with the app's CPU and memory. Read only: it watches streams and asks
// the read-only recordings API; it saves, plays back or changes nothing.
//
//   node scripts/load-test.js --url http://127.0.0.1:8787 --viewers 4 --cameras 3 --secs 60 --pid 1234
//
//   --url        the app (with its base path, e.g. https://host/nvr)       required
//   --viewers    browsers watching at once (1–50, default 2)
//   --cameras    live tiles each viewer opens (1–16, default 2); the first M cameras the app lists
//   --quality    sub (default) or main
//   --secs       how long each viewer watches (10–600, default 60)
//   --ramp       seconds over which the viewers arrive (0–120, default 5)
//   --rec-every  each viewer asks the recordings API every this many seconds (0 = off, default 30)
//   --nvr        only this recorder's cameras
//   --pid        the app's process id(s); its children (go2rtc) are measured too
//   --insecure   accept a self-signed certificate (e.g. the VM's Caddy CA)
//   --allow-remote  needed for anything but this computer (it loads the recorders' upload)
//   --json       print the summary as JSON
// Basic login (e.g. the VM's Caddy): NVR_LOAD_AUTH="user:password" in the environment.
//
// Every distinct camera is one stream from the recorder however many viewers watch it (go2rtc
// shares it), so the recorder's upload grows with --cameras and --quality, not with --viewers.
import { setTimeout as delay } from 'node:timers/promises';
import { parseOptions, summarize } from './load/plan.js';
import { basicAuthFrom, getJson } from './load/http-get.js';
import { playStream } from './load/live-viewer.js';
import { createUsageSampler } from './load/process-usage.js';

const dataOf = (res) => (res.json && typeof res.json === 'object' && 'data' in res.json ? res.json.data : res.json);

/** The first `count` playable streams of the chosen quality: [{ nvrId, cameraNo, stream }]. */
async function findStreams(opts, http) {
  const list = await getJson(`${opts.url}/api/nvrs`, http);
  if (list.status !== 200) throw new Error(`the app answered ${list.status} for its recorder list`);
  const nvrs = (dataOf(list) ?? []).filter((n) => !opts.nvr || n.id === opts.nvr);
  const found = [];
  for (const nvr of nvrs) {
    if (found.length >= opts.cameras) break;
    const res = await getJson(`${opts.url}/api/nvrs/${nvr.id}/cameras`, http);
    for (const cam of dataOf(res)?.cameras ?? []) {
      const s = cam[opts.quality];
      if (s?.live && s.stream && found.length < opts.cameras) found.push({ nvrId: nvr.id, cameraNo: cam.cameraNo, stream: s.stream });
    }
  }
  return found;
}

/** The read-only recordings questions a viewer asks, in turn. */
function recordingPaths(cam) {
  const day = new Date(Date.now() - 86_400_000);
  const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  return [
    '/api/status',
    `/api/nvrs/${cam.nvrId}/recordings/calendar?camera=${cam.cameraNo}&month=${ymd.slice(0, 7)}`,
    `/api/nvrs/${cam.nvrId}/recordings?camera=${cam.cameraNo}&from=${ymd}T10:00:00&to=${ymd}T11:00:00`,
  ];
}

/** One viewer: its tiles, and recordings API questions until they close. */
async function viewer(opts, http, streams, untilMs, api) {
  const holdMs = Math.max(1000, untilMs - Date.now());
  const tiles = streams.map((s) => playStream({ appUrl: opts.url, stream: s.stream, holdMs, ...http }));
  if (opts.recEvery > 0) {
    const paths = recordingPaths(streams[0]);
    for (let i = 0; Date.now() + 1000 < untilMs; i += 1) {
      const path = paths[i % paths.length];
      try {
        const res = await getJson(`${opts.url}${path}`, http);
        api.push({ path: path.split('?')[0], status: res.status, ms: res.ms, error: '' });
      } catch (err) {
        api.push({ path: path.split('?')[0], status: 0, ms: 0, error: err.message });
      }
      await delay(Math.min(opts.recEvery * 1000, Math.max(0, untilMs - Date.now())));
    }
  }
  return Promise.all(tiles);
}

function print(opts, streams, summary) {
  if (opts.json) { process.stdout.write(`${JSON.stringify({ options: { ...opts, url: opts.url }, streams: streams.map((s) => s.stream), ...summary }, null, 2)}\n`); return; }
  const s = (x) => (x ? `median ${x.median} ms, p90 ${x.p90} ms, max ${x.max} ms` : '–');
  const lines = [
    `${opts.viewers} viewers × ${streams.length} cameras (${opts.quality}) for ${opts.secs} s: ${streams.map((x) => x.stream).join(', ')}`,
    `Live: ${summary.live.playing}/${summary.live.streams} streams played; first video ${s(summary.live.firstVideoMs)}`,
    `      longest stall per stream ${s(summary.live.longestStallMs)}; ${summary.live.totalMb} MB in all, ~${summary.live.kbpsPerStream} kbit/s per stream`,
    `      errors: ${JSON.stringify(summary.live.errors)}`,
    `API:  ${summary.api.requests} requests, ${summary.api.failed} failed; ${s(summary.api.ms)}; errors: ${JSON.stringify(summary.api.errors)}`,
    ...(summary.usage ?? []).map((u) => `CPU/RAM ${u.name} (${u.pid}): CPU avg ${u.cpuAvg}% max ${u.cpuMax}% of one core; RAM max ${u.rssMaxMb} MB, end ${u.rssEndMb} MB`),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function main() {
  const parsed = parseOptions(process.argv.slice(2));
  if (parsed.error) { process.stderr.write(`${parsed.error}\n`); process.exit(2); }
  const opts = parsed.value;
  const http = { authorization: basicAuthFrom(process.env.NVR_LOAD_AUTH), insecure: opts.insecure };
  const streams = await findStreams(opts, http);
  if (!streams.length) throw new Error(`no playable ${opts.quality} stream found`);
  const sampler = opts.pids.length ? await createUsageSampler(opts.pids) : null;
  sampler?.start();
  const api = [];
  const runs = Array.from({ length: opts.viewers }, async (_, i) => {
    await delay(opts.viewers > 1 ? Math.round((opts.ramp * 1000 * i) / (opts.viewers - 1)) : 0);
    return viewer(opts, http, streams, Date.now() + opts.secs * 1000, api);
  });
  const live = (await Promise.all(runs)).flat();
  const usage = sampler ? await sampler.stop() : null;
  print(opts, streams, summarize({ live, api, usage, secs: opts.secs }));
}

main().catch((err) => { process.stderr.write(`Load test failed: ${err.message}\n`); process.exit(1); });
