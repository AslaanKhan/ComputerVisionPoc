// Round trip through the service from a JavaScript client (Node's built-in WebSocket, the browser's API),
// closer to what the lab page will see than the Python benchmark. Synthetic pictures only.
// Usage: node bench/bench_ws_node.mjs [runs]   (reads run/session.json; the service must be running)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const session = JSON.parse(readFileSync(fileURLToPath(new URL('../run/session.json', import.meta.url)), 'utf8'));
const RUNS = Number(process.argv[2] || 200);
const WARM = 20;
const CASES = [['dfine', 640, 1], ['dfine', 320, 1], ['dfine', 320, 4], ['dfine', 640, 4], ['yunet', 640, 1], ['sface', 112, 1]];
const enc = new TextEncoder();

function frame(header, bytes) {
  const h = enc.encode(JSON.stringify(header));
  const start = Math.ceil((8 + h.length) / 8) * 8;
  const buf = new Uint8Array(start + bytes.byteLength);
  buf.set([0x4e, 0x56, 0x41, 0x31]);
  new DataView(buf.buffer).setUint32(4, h.length, true);
  buf.set(h, 8);
  buf.set(bytes, start);
  return buf;
}

function read(buffer) {
  const dv = new DataView(buffer);
  const len = dv.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, len)));
  const start = Math.ceil((8 + len) / 8) * 8;
  const out = {};
  for (const o of header.outputs ?? []) out[o.name] = new Float32Array(buffer, start + o.offset, o.bytes / 4);
  return { header, out };
}

const stats = (t) => {
  const s = [...t].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { mean: +(t.reduce((a, b) => a + b, 0) / t.length).toFixed(2), p50: +at(0.5).toFixed(2), p95: +at(0.95).toFixed(2) };
};

const ws = new WebSocket(session.url, { headers: { Origin: 'http://127.0.0.1:8795' } });
ws.binaryType = 'arraybuffer';
const inbox = [];
let wake = null;
ws.onmessage = (e) => { inbox.push(e.data); if (wake) { wake(); wake = null; } };
const next = async () => { while (!inbox.length) await new Promise((r) => { wake = r; }); return inbox.shift(); };
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
ws.send(JSON.stringify({ type: 'hello', token: session.token, v: 1 }));
const welcome = JSON.parse(await next());
if (welcome.type !== 'welcome') throw new Error(JSON.stringify(welcome));

let id = 0;
for (const [op, size, batch] of CASES) {
  const pixels = new Uint8Array(batch * size * size * 4);
  for (let i = 0; i < pixels.length; i += 1) pixels[i] = (i * 2654435761) >>> 24;
  const rtt = [];
  const inService = [];
  for (let i = 0; i < WARM + RUNS; i += 1) {
    const t0 = performance.now();
    const extra = op === 'dfine' ? { outputs: 'compact' } : {}; // as the lab asks for D-FINE
    ws.send(frame({ id: (id += 1), op, size, batch, input: 'rgba8', ...extra }, pixels)); // a fresh frame each time, as the page would
    const reply = await next();
    const dt = performance.now() - t0;
    if (typeof reply === 'string') throw new Error(reply);
    const { header } = read(reply);
    if (i >= WARM) { rtt.push(dt); inService.push(header.ms.service); }
  }
  console.log(JSON.stringify({ op, size, batch, input: 'rgba8', outputs: op === 'dfine' ? 'compact' : 'full', round_trip_ms: stats(rtt), in_service_ms: stats(inService),
    per_picture_ms: +(rtt.reduce((a, b) => a + b, 0) / rtt.length / batch).toFixed(2) }));
}
ws.close();
