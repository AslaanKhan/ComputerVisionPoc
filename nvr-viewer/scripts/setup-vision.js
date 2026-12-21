// Installs what the Motion lab needs to identify objects in the browser, into public/vendor:
// - dfine/ and ort/: the D-FINE-S detector trained on Objects365 (366 kinds of things; Apache-2.0)
//   and ONNX Runtime Web to run it on the graphics card (MIT, from node_modules). The lab's main model.
// - vision/: Google MediaPipe Tasks Vision (Apache-2.0, from node_modules) and the EfficientDet-Lite0
//   and -Lite2 models (Apache-2.0, 80 kinds), used where the graphics card cannot run D-FINE.
// Downloads are checked against pinned SHA-256s. Run with `npm run vision` after `npm install`.
// The lab works without any of it, minus object labels.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../src/config.js';
import { logger } from '../src/logger.js';

const VENDOR_DIR = path.join(ROOT_DIR, 'public', 'vendor');
const MODULES = path.join(ROOT_DIR, 'node_modules');
const DFINE_REVISION = 'a61e4cdfe4f9d3188a305d91e37dbf38688ffbb8'; // onnx-community/dfine_s_obj365-ONNX
const DFINE_URL = `https://huggingface.co/onnx-community/dfine_s_obj365-ONNX/resolve/${DFINE_REVISION}`;

/** Files the browser loads, copied from installed packages: [package, from, to (under public/vendor)]. */
const PACKAGE_FILES = Object.freeze([
  ['@mediapipe/tasks-vision', 'vision_bundle.mjs', 'vision/vision_bundle.mjs'],
  ['@mediapipe/tasks-vision', 'wasm/vision_wasm_internal.js', 'vision/wasm/vision_wasm_internal.js'],
  ['@mediapipe/tasks-vision', 'wasm/vision_wasm_internal.wasm', 'vision/wasm/vision_wasm_internal.wasm'],
  // The same engine built to load as a module: the lab runs identification in a module worker.
  ['@mediapipe/tasks-vision', 'wasm/vision_wasm_module_internal.js', 'vision/wasm/vision_wasm_module_internal.js'],
  ['@mediapipe/tasks-vision', 'wasm/vision_wasm_module_internal.wasm', 'vision/wasm/vision_wasm_module_internal.wasm'],
  ['@mediapipe/tasks-vision', 'LICENSE', 'vision/LICENSE'],
  ['onnxruntime-web', 'dist/ort.webgpu.min.mjs', 'ort/ort.webgpu.min.mjs'],
  ['onnxruntime-web', 'dist/ort-wasm-simd-threaded.asyncify.mjs', 'ort/ort-wasm-simd-threaded.asyncify.mjs'],
  ['onnxruntime-web', 'dist/ort-wasm-simd-threaded.asyncify.wasm', 'ort/ort-wasm-simd-threaded.asyncify.wasm'],
]);

const NOTICES = Object.freeze([
  ['ort/NOTICE.txt', 'ONNX Runtime Web 1.31.1, (c) Microsoft Corporation, MIT License. https://github.com/microsoft/onnxruntime\n'],
  ['dfine/NOTICE.txt', `D-FINE-S trained on Objects365 (Peterande/D-FINE, weights ustc-community/dfine-small-obj365),
Apache License 2.0. ONNX export: onnx-community/dfine_s_obj365-ONNX at revision ${DFINE_REVISION}.
Check the Objects365 dataset terms before any use beyond testing.\n`],
  ['faces/NOTICE.txt', `From the OpenCV Zoo (https://github.com/opencv/opencv_zoo):
YuNet face detection (face_detection_yunet_2023mar.onnx), MIT License, (c) 2020 Shiqi Yu.
SFace face recognition (face_recognition_sface_2021dec.onnx), Apache License 2.0.
Face pictures of people stay on this computer: nothing here sends or stores them.\n`],
]);

const MODELS = Object.freeze([{
  file: 'dfine/dfine_s_obj365.onnx',
  url: `${DFINE_URL}/onnx/model.onnx`,
  sha256: '372feaa33ac6ba67d7df8589628f6abc395b3c6981c4edc70dfcfe2949751120',
}, {
  // The model's settings, including the names of its 366 kinds.
  file: 'dfine/dfine_s_obj365.config.json',
  url: `${DFINE_URL}/config.json`,
  sha256: '95c10332980a8f078418f142d32aed89149cd4c46e7951f0d7b8bad38ee96689',
}, {
  file: 'vision/models/efficientdet_lite0.tflite',
  url: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite',
  sha256: '0720bf247bd76e6594ea28fa9c6f7c5242be774818997dbbeffc4da460c723bb',
}, {
  // Used when the browser can run it on the graphics card but not D-FINE (about 40 ms a look).
  file: 'vision/models/efficientdet_lite2.tflite',
  url: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float32/1/efficientdet_lite2.tflite',
  sha256: 'ad2abbf2b4e10585e15176fd7b5ef03c28dda959ae26fc142549fdd1814db91d',
}, {
  // Finds faces and their 5 landmarks (eyes, nose, mouth corners); 233 kB.
  file: 'faces/face_detection_yunet_2023mar.onnx',
  url: 'https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx',
  sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
}, {
  // Turns an aligned 112 × 112 face into 128 numbers; the same person's faces give close numbers.
  file: 'faces/face_recognition_sface_2021dec.onnx',
  url: 'https://huggingface.co/opencv/face_recognition_sface/resolve/main/face_recognition_sface_2021dec.onnx',
  sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
}]);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function copyPackages() {
  for (const [pkg, from, to] of PACKAGE_FILES) {
    const source = path.join(MODULES, pkg, from);
    if (!existsSync(source)) throw new Error(`${pkg} is not installed (missing ${from}): run "npm install" first.`);
    const target = path.join(VENDOR_DIR, to);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
  }
  for (const [file, text] of NOTICES) await writeFile(path.join(VENDOR_DIR, file), text);
}

async function fetchModel({ file, url, sha256: expected }) {
  const target = path.join(VENDOR_DIR, file);
  if (existsSync(target) && sha256(await readFile(target)) === expected) return;
  logger.info(`Downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  const got = sha256(body);
  if (got !== expected) throw new Error(`${file}: checksum mismatch (got ${got}); not installed.`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
}

async function main() {
  for (const model of MODELS) await mkdir(path.dirname(path.join(VENDOR_DIR, model.file)), { recursive: true });
  await copyPackages();
  for (const model of MODELS) await fetchModel(model);
  logger.info(`Motion lab object detection installed in ${VENDOR_DIR}`);
}

main().catch((err) => {
  logger.error(err.message);
  process.exit(1);
});
