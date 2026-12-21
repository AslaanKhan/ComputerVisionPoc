// Many cameras through the lab's own service client (nvr-viewer/tools/lab/ai-native.js look()): each camera
// asks for one picture every 1/looks seconds (whole picture, RF-DETR 640, compact answer). Pictures asked for
// together or while a batch is out travel as one batch; `pipeline` batches may be out at once.
// Reports looks a second answered, the batch sizes that went, and the time from asking to the answer.
// Usage: node bench/bench_cameras_node.mjs [cameras=16] [looks=4] [seconds=15] [pipeline=2] [op=rfdetr] [size=640]
// (reads run/session.json; the service must be running). Synthetic pictures only.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createNativeClient } from '../../nvr-viewer/tools/lab/ai-native.js';

const [cameras = 16, looks = 4, seconds = 15, pipeline = 2] = process.argv.slice(2, 6).map(Number);
const op = process.argv[6] || 'rfdetr';
const size = Number(process.argv[7] || 640);
const session = JSON.parse(readFileSync(fileURLToPath(new URL('../run/session.json', import.meta.url)), 'utf8'));
const ORIGIN = 'http://127.0.0.1:8795';

class OriginSocket extends WebSocket {
  constructor(url) { super(url, { headers: { Origin: ORIGIN } }); }
}
const client = createNativeClient({
  WebSocketImpl: OriginSocket, pipeline,
  fetchImpl: async () => ({ ok: true, json: async () => ({ url: session.url, token: session.token }) }),
});
if (!(await client.connect())) throw new Error('the service did not answer');
for (let t = 0; t < 100 && !client.has(op, size, 1); t += 1) await new Promise((r) => { setTimeout(r, 100); });

const picture = new Uint8Array(size * size * 4);
for (let i = 0; i < picture.length; i += 1) picture[i] = (i * 2654435761) >>> 24;
const batches = new Map();
const waits = [];
let answered = 0;
let failed = 0;
let running = true;

async function camera(k) {
  const gap = 1000 / looks;
  let due = performance.now() + (k * gap) / cameras; // cameras spread over one gap
  while (running) {
    const wait = due - performance.now();
    if (wait > 0) await new Promise((r) => { setTimeout(r, wait); });
    due += gap;
    const t0 = performance.now();
    try {
      const { header } = await client.look(op, size, picture.slice(), { compact: true });
      waits.push(performance.now() - t0);
      answered += 1;
      if (header.ms) batches.set(header.ms.batch, (batches.get(header.ms.batch) ?? 0) + 1);
    } catch {
      failed += 1;
    }
    if (performance.now() > due + gap) due = performance.now(); // fell behind: do not pile up
  }
}

const start = performance.now();
const tasks = Array.from({ length: cameras }, (_, k) => camera(k));
await new Promise((r) => { setTimeout(r, seconds * 1000); });
running = false;
await Promise.all(tasks);
const elapsed = (performance.now() - start) / 1000;
client.close();
const s = [...waits].sort((a, b) => a - b);
const at = (p) => +(s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0).toFixed(1);
console.log(JSON.stringify({
  op, size, cameras, looksPerCameraPerS: looks, pipeline, wanted: cameras * looks,
  answeredPerS: +(answered / elapsed).toFixed(1), failed,
  batchesBySize: Object.fromEntries([...batches].map(([b, n]) => [b, Math.round(n / b)])),
  askToAnswerMs: { p50: at(0.5), p95: at(0.95) },
}));
