# NVR AI service (TensorRT, this PC only)

The AI lab's models — RF-DETR Nano (objects, default), D-FINE S (objects, fallback), YuNet (face finding),
SFace (face reading) — on this PC's NVIDIA card through ONNX Runtime + TensorRT, for the lab page served by `npm run lab`
(`nvr-viewer/tools/lab/dev-server.js`). The lab keeps its own pre- and post-processing; only the model run
moves here. When this service is not running, still warming up, busy or gone, the lab uses WebGPU as before.

**Never on a server.** It listens on `127.0.0.1` only (not configurable), checks the page's Origin and Host,
and wants a per-start token that only the lab dev server hands out. It is not part of the app's Docker image.

Wire protocol: [PROTOCOL.md](PROTOCOL.md).

## How the lab uses it

`npm run lab` (nvr-viewer/tools/lab/dev-server.js) answers `GET /lab-ai/session` with this service's
`{ url, token }` from `run/session.json` (404 when the service is not running; `LAB_AI=0` turns it off;
`LAB_AI_SESSION=<path>` if this folder lives elsewhere). The lab's detection worker loads
`/nvr/lab-tools/ai-native.js` (only the lab server serves it), connects, and sends detector (RF-DETR or D-FINE), YuNet
and SFace pictures here first; on any refusal, timeout or lost connection that look runs on WebGPU, and the client
reconnects by itself (2 s, doubling to 30 s). Each detection result says `backend: 'tensorrt' | 'webgpu'`.
The watch station's headless browser loads the same pages from the lab server, so it uses the service too.
A lab server on another port must be added to `NVR_AI_ORIGINS`.

**Detector choice.** The lab panel's "Detector" list picks the model and size (saved in the browser):
RF-DETR N 640 (default), RF-DETR N 960 ("accurate"), D-FINE S 640, D-FINE S 320. Whole-picture looks use the
chosen model and size; the quick person close-ups ask for 320, which D-FINE runs at 320 and RF-DETR at
640 (its smallest size).
Without the service the same choice runs on WebGPU; if RF-DETR cannot load there, D-FINE stands in.

**Many cameras.** Each lab (camera) asks for its own looks; the client (`ai-native.js look()`) puts pictures
asked at the same moment, or while earlier batches are still out, into one request of up to 8 (the largest
engine batch offered that is not bigger than the queue), and keeps up to 2 requests in flight while it
gathers the next. The service also merges same-size detector pictures from different connections into one
run, padding to the next engine batch. With the service answering, up to 8 labs hold a detection turn at
once (WebGPU: 1).

## Requirements

- Windows 11, NVIDIA driver with CUDA 13 (tested: RTX 4050 Laptop 6 GB, driver 581.86), Python 3.13.
- About 4.3 GB of disk for `.venv` (the CUDA, cuDNN and TensorRT DLLs come as pip wheels), 81 MB of models,
  about 0.4 GB of engine cache.

## Setup (once)

```powershell
cd "C:\Users\arsla\Desktop\New folder\nvr-ai-service"
.\setup.ps1 -Dev        # .venv from requirements.txt (exact versions, every file checked by sha256),
                        # copies the 3 models from ..\nvr-viewer\public\vendor and checks their sha256
```

`requirements.txt` is generated from `requirements.in` (command at its top). Pins: onnxruntime-gpu 1.32.0,
tensorrt-cu13-libs 10.16.1.11 (ORT 1.32 loads `nvinfer_10.dll`: TensorRT 11 does not work), numpy 2.5.5,
websockets 17.4. The TensorRT wheel comes from `pypi.nvidia.com` (still hash-checked).

## Start / stop / status

```powershell
.\start.ps1              # in the background (hidden); -Foreground to run in this window (Ctrl+C stops it)
.\start.ps1 -Wait 1800   # ... and wait until every engine is ready
.\stop.ps1               # clean stop: open requests finish (5 s at most), token file removed; forced after 20 s
.venv\Scripts\python.exe -I ctl.py status     # versions, GPU, every engine's state and times, queues, cache size
.venv\Scripts\python.exe -I ctl.py wait 600
```

The first start on a PC builds the TensorRT engines (see timings below); until a shape's engine is ready,
requests for it get `warming_up` at once and the lab uses WebGPU for them. Later starts load the engines
from the cache in seconds.

Settings (environment variables, all optional):

| variable | default | meaning |
|---|---|---|
| `NVR_AI_PORT` | 8797 | port on 127.0.0.1 |
| `NVR_AI_ORIGINS` | `http://127.0.0.1:8795,http://localhost:8795` | pages allowed to connect (only `http://127.0.0.1:`, `localhost:`, `[::1]:` origins are accepted) |
| `NVR_AI_DETECTORS` | `rfdetr,dfine` | detectors to load; the first is the default and is built first |
| `NVR_AI_RFDETR_SIZES` / `NVR_AI_RFDETR_BATCHES` | `640,960` / `1,2,4,8` | RF-DETR shapes (960 always batch 1 only: bigger 960 batches do not fit a 6 GB card) |
| `NVR_AI_RFDETR_PRECISION` | `auto` | `auto`: RF-DETR in fp16 for every shape whose fp16 engine passed the gate (below; today all five), fp32 for the rest. **`fp32` puts every RF-DETR shape back on fp32** (the one setting to undo fp16). `fp16` forces fp16 unchecked (testing only) |
| `NVR_AI_DFINE_SIZES` / `NVR_AI_DFINE_BATCHES` | `320,640` / `1` | D-FINE shapes to keep engines for (each costs ~43 MB disk, ~150 MB GPU memory) |
| `NVR_AI_MAX_CONNECTIONS` / `NVR_AI_MAX_INFLIGHT` / `NVR_AI_MAX_QUEUE` | 16 / 8 / 32 | limits. Connections: one per lab page (1..64); a 5th page was refused at the old 4. A connection costs only a socket: the GPU work stays capped by the queue (pictures waiting per model, all connections together), and every connection needs this run's token |
| `NVR_AI_BUILD_ON_START` | 1 | 0: do not build or load engines (testing) |
| `NVR_AI_PROVIDER` | trt | `cuda` or `cpu` for comparison |
| `NVR_AI_CACHE_DIR`, `NVR_AI_LOG_DIR`, `NVR_AI_RUN_DIR`, `NVR_AI_MODELS_DIR` | folders below | |

## Where things live

| folder | what | remove with |
|---|---|---|
| `.venv\` | Python and the NVIDIA runtime wheels (~4.3 GB) | delete the folder; `setup.ps1` rebuilds it |
| `models\` | the ONNX files + their NOTICE files (about 140 MB; RF-DETR N 640 and 960 are 2 × ~30 MB, copied from `eval\exports\` by `setup.ps1`) | delete; `setup.ps1` copies them again |
| `cache\engines\<recipe>\<model>_<size>x<batch>\` | one TensorRT engine per input shape (~43 MB each for D-FINE). Recipes: `fp32-notf32-v2`, `fp16-notf32-v1` (gated fp16; holds `gate.json`, the verdict bound to the engine files' sha256) | `.\stop.ps1; Remove-Item -Recurse cache` — the next start rebuilds everything |
| `cache\timing\<recipe>\` | TensorRT timing cache (makes later builds faster) | as above |
| `logs\service.log` | rotated at 5 MB, 5 kept (≤ 30 MB). Request facts only, never pictures or results | delete when stopped |
| `run\session.json` | port + this run's token; exists only while running | removed on stop |

Clear the engine cache after a driver, TensorRT or model change (an engine that no longer loads is rebuilt
automatically once). `<recipe>` (`nvr_ai/runtime.py RECIPES`) changes when the way engines are built changes,
so old engines are never loaded by mistake; delete old recipe folders by hand.

Everything the service writes is inside this folder. Removing the folder removes it completely.

## Accuracy: how the engines are built, and why

Checked against ONNX Runtime on the processor (fp32) on fixed synthetic pictures (`tests/test_parity.py`):

- **D-FINE: fp32 only.** fp16 makes D-FINE's boxes useless (earlier benchmark).
- **TensorRT's GridSample breaks D-FINE**: all of D-FINE in TensorRT gave matched-box IoU 0.45–0.87 against
  the processor (with or without TF32). D-FINE's 9 GridSample nodes therefore run on CUDA
  (`trt_op_types_to_exclude`), the rest in TensorRT.
- **TF32 off** (`NVIDIA_TF32_OVERRIDE=0`, CUDA `use_tf32=0`): with TF32 the weaker guesses still moved a
  little (IoU 0.95–0.99, score differences up to 0.014).
- Result: D-FINE matches the processor to 4–5 decimals (below), YuNet scores within 0.01, SFace cosine > 0.9999.
  Note: the earlier benchmark's TensorRT numbers (D-FINE 640 = 8.5 ms) were for the inaccurate all-TensorRT
  engine; the accurate one is about as fast (9.7 ms at 640, 6.5 ms at 320 inside the service).

**RF-DETR Nano** (deformable attention, 2 GridSample nodes) is built like D-FINE: GridSample on CUDA, TF32 off,
one engine per shape. It runs in **fp16 wherever that engine passed the fp16 gate** (all five shapes today), else fp32.

- **fp16 gate** (`nvr_ai/gate.py RULE`, measured by `eval/gate_fp16.py`; **approved by the user on 2026-12-21**,
  replacing "mean IoU ≥ 0.99", which every fp16 build missed at about 0.987 with AP50 unchanged). Against
  ONNX Runtime on the processor (fp32, same model file), all must hold:
  - person AP50 on the 440 eval frames no more than 0.5 point lower;
  - at the scores the lab acts on for people — 0.45 (shown, `inventory.js SHOW_SCORE`) and 0.5 (starts a tracked
    person, `people.js minScore`) — recall (people found, IoU 0.5, pseudo ground truth) no more than 0.5 point
    lower, and the share of false positives among kept boxes (1 − precision) no more than 0.5 point higher;
  - mean IoU of the processor's confident boxes (score ≥ 0.3) on the 30 parity frames ≥ 0.98.

  The verdict (`gate.json`, next to the engine) is bound to the engine files' sha256 and re-judged against the
  current rule when the service starts: a rebuilt engine or a verdict made under another rule means fp32 for
  that shape until the gate runs again. Results (`eval/results/gate-fp16.json`):

  | engine | mean IoU | AP50 CPU → fp16 | recall @0.45 | false pos. @0.45 | recall @0.5 | false pos. @0.5 | verdict |
  |---|---|---|---|---|---|---|---|
  | 640×1 | 0.9872 | 0.831 → 0.832 | 57.6 → 58.1 % | 4.6 → 4.4 % | 53.8 → 54.1 % | 3.0 → 3.1 % | pass |
  | 640×2 | 0.9874 | 0.831 → 0.832 | 57.6 → 57.6 % | 4.6 → 4.9 % | 53.8 → 53.8 % | 3.0 → 3.4 % | pass |
  | 640×4 | 0.9866 | 0.831 → 0.834 | 57.6 → 58.0 % | 4.6 → 4.2 % | 53.8 → 54.0 % | 3.0 → 3.2 % | pass |
  | 640×8 | 0.9873 | 0.831 → 0.832 | 57.6 → 57.9 % | 4.6 → 4.3 % | 53.8 → 54.1 % | 3.0 → 3.0 % | pass |
  | 960×1 | 0.9869 | 0.860 → 0.860 | 58.4 → 58.1 % | 3.1 → 3.3 % | 53.4 → 53.7 % | 2.2 → 2.2 % | pass |

  Under the earlier rule (mean IoU ≥ 0.99) all failed; keeping layer norms, attention, the exp or the box head
  in fp32 (`eval/fp16_variants.py`) reached at most 0.9897.
- **Tests:** `tests/test_parity.py` checks each shape in the precision the service chose: fp32 strictly (matched
  boxes IoU > 0.99, score difference < 0.01); fp16 must hold a passing verdict and keep the confident boxes'
  mean IoU ≥ 0.98 on the synthetic pictures. `tests/test_parity_fp32.py` keeps checking the fp32 RF-DETR engines
  strictly (640×1, 640×4, 960×1; all pass).
- **Run the gate again** after a driver, TensorRT or model change (the service falls back to fp32 by itself until
  then): `.\stop.ps1`, then in `eval\`: `..\.venv\Scripts\python.exe gate_fp16.py` (every RF-DETR shape; about 10 min
  with the processor reference cached, which takes 3 min at 640 and 16 min at 960 the first time), then `.\start.ps1`.
- **Back to fp32:** set `NVR_AI_RFDETR_PRECISION=fp32` and restart. The fp32 engines stay in the cache.

## Measured on this PC (2026-12-21)

RTX 4050 Laptop 6 GB, i5-12450HX, synthetic pictures. Final engine recipe (`fp32-notf32-v2`).

**Start-up**

| | time | notes |
|---|---|---|
| cold (empty cache: builds 10 engines) | **589 s** until all ready; first engine (D-FINE 640×1) after 96 s | per engine: D-FINE 40–96 s, YuNet 20 s, SFace 28 s |
| warm (engines cached) | **14–24 s** until all ready | first engine of a run 3.5–12 s (CUDA start-up), the rest 0.2–1.8 s each |
| `warming_up` answer while building | 40 ms (a 1.6 MB request); ping stays < 1 ms during builds | |
| clean stop (`stop.ps1`) | 3–11 s | |

**Through the service** (WebSocket round trip on 127.0.0.1, `rgba8` input; D-FINE with `outputs: compact`):

| model | JS client (Node's WebSocket) round trip, mean / p50 | of which inside the service (mean) | model run alone (mean) |
|---|---|---|---|
| D-FINE 640 × 1 | 38 / 33 ms | 26 ms (p50 21) | 9.7 ms |
| D-FINE 320 × 1 | 11.8 / 10.7 ms | 9.1 ms | 6.5 ms |
| D-FINE 320 × 4 | 26 / 23 ms (6.5 ms a picture) | 16.5 ms | 13.0 ms |
| D-FINE 640 × 4 | 74 / 70 ms (18.5 ms a picture) | 38 ms | 30 ms |
| YuNet 640 | 14.6 / 12.8 ms | 5.0 ms | 2.8 ms |
| SFace 112 | 3.6 / 3.6 ms | 2.9 ms | 2.9 ms |

Python client (`bench/bench_service.py`, full outputs): D-FINE 640×1 19 ms, 320×1 9.7 ms, 320×4 31 ms,
640×4 75 ms, YuNet 13 ms, SFace 3.7 ms. Sending `f32` instead of `rgba8` costs 1.5–2× (4× the bytes).
The difference between the round trip and the model run is moving the picture (1.6 MB per 640 picture):
Python's WebSocket server reads about 150–300 MB/s.

**In the lab's detection worker in Brave** (draw + read pixels + run + decode; same synthetic frames):

| per look | TensorRT service | WebGPU (same worker, service stopped) |
|---|---|---|
| D-FINE 640 × 1 | 44 ms | 79 ms |
| D-FINE 640 × 2 | 83 ms | 101 ms |
| D-FINE 640 × 4 | 148 ms | 167 ms |
| D-FINE 320 × 1 | 17.5 ms | 62 ms |
| D-FINE 320 × 2 | 30 ms | 62 ms |
| D-FINE 320 × 4 | 48 ms | 84 ms |

**RF-DETR N and many cameras, fp16** (`bench/bench_cameras.py`, Python client, 2 requests in flight; faces on =
1 YuNet + 2 SFace per 4 detector pictures on a second connection):

| | batch 1 | batch 4 | batch 8 |
|---|---|---|---|
| RF-DETR 640 fp16, faces off: pictures/s (card busy) | 75 (54 %) | 89 (62 %) | 92 (73 %) |
| RF-DETR 640 fp16, faces on | 72 | 74 | 90 |
| model run per picture (in the service, under load) | 9.4 ms | 7.8 ms | 7.8 ms |
| service time per request (p50) | 14 ms | 46 ms | 88 ms |
| RF-DETR 960 fp16 (batch 1 only) | 41 pictures/s, 19 ms a picture | | |
| for comparison, fp32: RF-DETR 640 / 960 | 42 / 13 pictures/s, 23 / 74 ms a picture | | |
| D-FINE 640 fp32 (reference) | 67 pictures/s, 12 ms a picture | | |

In fp16 the card is no longer the limit: about 80–90 pictures/s is the most one client gets through,
because each 640 picture is 1.6 MB to move (Python's WebSocket server reads about 150–300 MB/s).

**Cameras through the lab's own client** (`bench/bench_cameras_node.mjs`: N cameras, each asking on its own
timer through `ai-native.js look()`, pipeline 2; card busy from `nvidia-smi`, 0.5 s samples, noisy):

| cameras × looks/s | fp16: answered/s | ask → answer p50 / p95 | card busy | fp32, same load |
|---|---|---|---|---|
| 24 × 2 | 48 | 21 / 42 ms | 36 % | over capacity (fp32 tops out at 41/s) |
| 30 × 2 | 60 | 21 / 45 ms | 41 % | |
| 36 × 2 | 71.8 | 35 / 78 ms | 51 % | |
| 42 × 2 (over) | 81.7 | 322 / 525 ms (batches of 8) | — | |
| 12 × 4 | 48 | 21 / 30 ms | 37 % | |
| 15 × 4 | 60 | 24 / 61 ms | 47 % | |
| 18 × 4 | 72 | 29 / 108 ms | — | |
| 21 × 4 (over) | 82.2 | 243 / 321 ms | 61 % | |
| fp32 for comparison: 16 × 2 / 8 × 4 | 32 / 32 | 35 / 159, 35 / 44 ms | 68 % / 67 % | |

**Capacity, RF-DETR N 640 fp16: about 36 cameras at 2 looks/s, about 18 cameras at 4 looks/s** (answers in
about 30 ms, p95 under 110 ms). That is before the card reaches 70 % (it ran at about 50 %): moving the pictures
is the limit, not the GPU. (fp32: 16 and 8, at 70 % card busy.) A repeat of these loads later on 2026-12-22 could
not be measured: the PC ran out of memory (other programs), and the service process died during that run.

**RF-DETR engines:** fp16 builds 64–97 s each (640×2 64 s, 640×4 79 s, 640×1 97 s); with all 9 default engines
in fp16 where they passed, the service starts warm in 11 s and uses about 1.8 GB of GPU memory (2.5 GB used on
the card). First fp32 builds (timing cache warm from D-FINE): 640×1 35 s, 640×2 20 s, 640×4 21 s,
640×8 28 s, 960×1 18 s. Warm start with all 9 default engines (RF-DETR 640×1/2/4/8 and 960×1, D-FINE 320×1
and 640×1, YuNet, SFace): 14 s. GPU memory with the service running: about 3.8 GB (5.06 GB used on the card
against 1.3 GB without it). 960 at batch 2 ran out of memory and 960×4 fell back to CUDA silently; the
service now marks such a fallback as failed instead of using it, and builds 960 at batch 1 only.

**Resources (before RF-DETR):** GPU memory for all 10 engines about 3.0 GB (of 6 GB; fewer D-FINE batches use less:
`NVR_AI_DFINE_BATCHES=1,4`). Disk: `.venv` 4.1 GB, models 78 MB, engine cache 401 MB, logs ≤ 30 MB.

**Accuracy** (tests/test_parity.py, through the service against ONNX Runtime on the processor): D-FINE all six
shapes tested, top-30 guesses per picture: mean IoU ≥ 0.99999, score difference ≤ 0.00002. YuNet scores and
SFace embeddings within the tolerances (all pass).

## Tests

```powershell
.venv\Scripts\python.exe -I -m pytest -m "not gpu"   # protocol, Origin/Host/token, malformed input, limits, queues (no GPU)
.venv\Scripts\python.exe -I -m pytest -m gpu          # TensorRT through the service vs. ONNX Runtime on the processor
node bench\bench_ws_node.mjs                          # round trips from a JavaScript client (service running)
.venv\Scripts\python.exe -I bench\bench_cameras.py --op rfdetr --size 640 --batches 1,4,8   # throughput, faces off/on, cameras at 70 %
node bench\bench_cameras_node.mjs 16 2 15 2           # cameras, looks/s each, seconds, pipeline: through ai-native.js look()
.venv\Scripts\python.exe -I bench\bench_service.py    # round trips from Python; --direct: session.run only
```

## Licences

| component | licence | note |
|---|---|---|
| D-FINE S weights (`dfine_s_obj365.onnx`, Peterande/D-FINE, ustc-community, ONNX by onnx-community) | Apache-2.0 (code and weights) | **Trained on Objects365. Objects365's own terms must be checked before any non-research or commercial use. Not decided here: flagged.** |
| RF-DETR Nano (`rfdetr_n_640.onnx`, `rfdetr_n_960.onnx`; Roboflow rf-detr, checkpoint `rf-detr-nano.pth`, exported here with a dynamic batch) | Apache-2.0 (code and weights) | COCO-trained. **Open question, as in `investigation/model-eval.md`:** Roboflow does not say per checkpoint whether pretraining used Objects365 (the RF-DETR paper does). Treat it like D-FINE's Objects365 question until confirmed. |
| YuNet (`face_detection_yunet_2023mar.onnx`, OpenCV Zoo) | MIT | |
| SFace (`face_recognition_sface_2021dec.onnx`, OpenCV Zoo) | Apache-2.0 | face recognition: local data-protection rules apply to its use |
| ONNX Runtime (onnxruntime-gpu) | MIT | |
| TensorRT (tensorrt-cu13-libs) | NVIDIA TensorRT licence (proprietary, redistribution limited) | fine to install per PC; do not ship the DLLs |
| CUDA runtime, cuBLAS, cuFFT, cuRAND, NVRTC, nvJitLink, cuDNN (nvidia-* wheels) | NVIDIA EULAs (proprietary) | as above |
| numpy | BSD-3-Clause | |
| websockets | BSD-3-Clause | |
| flatbuffers, protobuf, packaging (dependencies) | Apache-2.0 / BSD-3-Clause / Apache-2.0 or BSD | |

See `models\NOTICE-*.txt` for the model sources.
