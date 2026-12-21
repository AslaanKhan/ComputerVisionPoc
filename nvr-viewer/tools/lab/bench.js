// Model speed page: times the lab's models (D-FINE, YuNet, SFace) on this computer at several input
// sizes and batch sizes, with made-up pictures, so choices about the look rate rest on measurements.
// A size the model file does not accept is shown as "not accepted".
import { el } from './page-kit.js';

const VENDOR = '/nvr/vendor/';
const RUNS = 8;
const WARM = 2;
const QUIET = 3;
const PLAN = Object.freeze([
  { model: 'D-FINE S (objects)', file: 'dfine/dfine_s_obj365.onnx', where: 'webgpu', sizes: [640, 480, 320], batches: [1, 2, 4] },
  { model: 'YuNet (faces, finding)', file: 'faces/face_detection_yunet_2023mar.onnx', where: 'wasm', sizes: [640, 320, 160], batches: [1] },
  { model: 'YuNet (faces, finding)', file: 'faces/face_detection_yunet_2023mar.onnx', where: 'webgpu', sizes: [640, 320, 160], batches: [1] },
  { model: 'SFace (faces, reading)', file: 'faces/face_recognition_sface_2021dec.onnx', where: 'webgpu', sizes: [112], batches: [1, 4] },
]);

const $ = (id) => document.getElementById(id);
const say = (text) => { $('status').textContent = text; };
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

function row(cells) {
  $('rows').append(el('tr', {}, ...cells.map((c) => el('td', { textContent: String(c) }))));
}

async function timeOne(ort, session, size, batch) {
  const input = new Float32Array(batch * 3 * size * size).map(() => Math.random());
  const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [batch, 3, size, size]) };
  const times = [];
  for (let i = 0; i < WARM + RUNS; i += 1) {
    const start = performance.now();
    await session.run(feeds);
    if (i >= WARM) times.push(performance.now() - start);
  }
  return median(times);
}

async function measure() {
  $('run').disabled = true;
  $('rows').replaceChildren();
  const ort = await import(`${VENDOR}ort/ort.webgpu.min.mjs`);
  ort.env.wasm.wasmPaths = `${VENDOR}ort/`;
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';
  for (const p of PLAN) {
    say(`Loading ${p.model} (${p.where})…`);
    let session;
    try {
      session = await ort.InferenceSession.create(`${VENDOR}${p.file}`, { executionProviders: [p.where], logSeverityLevel: QUIET });
    } catch (err) {
      row([p.model, p.where, '—', '—', `could not load: ${err.message}`, '']);
      continue;
    }
    for (const size of p.sizes) {
      for (const batch of p.batches) {
        say(`Timing ${p.model} at ${size} × ${size}, batch ${batch}…`);
        try {
          const ms = await timeOne(ort, session, size, batch);
          row([p.model, p.where, `${size} × ${size}`, batch, ms.toFixed(1), (ms / batch).toFixed(1)]);
        } catch (err) {
          row([p.model, p.where, `${size} × ${size}`, batch, 'not accepted', String(err.message).slice(0, 80)]);
        }
      }
    }
    await session.release();
  }
  say('Done.');
  $('run').disabled = false;
}

$('run').addEventListener('click', () => { measure().catch((err) => { say(`Failed: ${err.message}`); $('run').disabled = false; }); });
