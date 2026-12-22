# NVR AI service — wire protocol v1

One WebSocket at `ws://127.0.0.1:8797/v1`. No compression (the server declines `permessage-deflate`).
Text frames are JSON control messages; binary frames carry pictures in and model outputs out.

## Connecting

1. The page gets `{ url, token }` from the lab dev server (`GET /lab-ai/session`, Phase 2). The token is
   new on every service start; the service writes it to `run/session.json`, which only this Windows user can read.
2. The browser opens the socket. The service refuses the handshake (HTTP 403) unless
   - `Origin` is one of `NVR_AI_ORIGINS` (default `http://127.0.0.1:8795`, `http://localhost:8795`), and
   - `Host` is `127.0.0.1:<port>` or `localhost:<port>` (stops DNS-rebinding pages).
   It answers 503 when 16 connections (`NVR_AI_MAX_CONNECTIONS`) are already open or it is stopping, 404 for another path.
   Each lab page holds one connection; the GPU work is capped by the shared queue (`NVR_AI_MAX_QUEUE`), not by connections.
3. The first message must be, within 5 s:
   `{"type":"hello","token":"<token>","v":1}`
   Wrong or missing token: close code **4401**. Nothing sent in time: close code **4408**.
4. The service answers `{"type":"welcome","v":1,"service":"0.1.0","detectors":["rfdetr","dfine"],"ops":{…},
   "inputs":["f32","rgb8","rgba8"],"maxMessageBytes":…,"maxInflight":8,"progress":{"ready":n,"failed":n,"total":13}}`.
   Per op: `sizes`, `batches["640"]` (batch sizes with an engine, e.g. `[1,2,4,8]` for RF-DETR 640),
   `maxBatch["640"]` (the most pictures one request may hold), `precision["640x8"]` (`fp32` or `fp16`) and `outputs`.
   `detectors` lists the object detectors this run offers, the default first (`NVR_AI_DETECTORS`); an op not
   offered is refused as unknown.

## Binary frames

```
bytes 0..3   "NVA1"
bytes 4..7   H = header length, uint32 little-endian
bytes 8..    header, UTF-8 JSON (H bytes, at most 4096)
             zero padding to a multiple of 8 bytes from the frame start
             payload
```

### Request

Header: `{"id": 17, "op": "dfine", "size": 640, "batch": 2, "input": "rgba8", "outputs": "compact"}`

`outputs` (object detectors only, optional): `"full"` (default) returns the model's own outputs;
`"compact"` returns `best_logit` [b,300], `best_kind` [b,300] (whole numbers as float32) and `pred_boxes` [b,300,4]
(centre x, centre y, w, h in 0..1) — exactly what `dfine.js decodeBest()` reads, 30–60× fewer bytes, for either
detector. The lab uses compact.

| op       | size     | batch | model input (what the browser builds)                                            |
|----------|----------|-------|----------------------------------------------------------------------------------|
| `rfdetr` | 640, 960 | 1–8 (960: 1–4) | `input` [b,3,s,s]: R,G,B planes, (value/255 − ImageNet mean) / std (`rfdetr.js toInput`) |
| `dfine`  | 320, 640 | 1–4   | `pixel_values` [b,3,s,s]: R,G,B planes, value/255 (`dfine.js toInput`)          |
| `yunet`  | 640      | 1     | `input` [1,3,640,640]: B,G,R planes, 0..255 (`faces.js toYunetInput`)           |
| `sface`  | 112      | 1     | `data` [1,3,112,112]: R,G,B planes, 0..255 (`faces.js toSfaceInput`)            |

A detector request may hold any number of pictures up to `maxBatch`, e.g. several cameras' frames. Requests of
the same op and size waiting at the same moment (from any connection) run together; a count with no engine of
its own runs padded on the next bigger one (3 pictures on the 4-picture engine). Answers always hold exactly the
pictures of that request, in order.

`input` says what the payload is:

- `rgba8` — the `ImageData.data` bytes as they come (b × s × s × 4). The service does the browser's conversion
  itself, bit for bit (tested). Least work in the page and a quarter of the bytes of `f32`. **Use this.**
- `rgb8` — the same without alpha (b × s × s × 3).
- `f32` — the model input exactly as the browser builds it today (Float32Array, b × 3 × s × s, little-endian).

The payload length must be exact. `id` is any whole number 0 … 2^53−1, chosen by the client; answers can
come back in a different order than the requests (faces and objects run on separate queues).

### Result

Header: `{"id":17,"op":"dfine","ok":true,"outputs":[{"name":"logits","dtype":"float32","shape":[2,300,366],"offset":0,"bytes":878400},
{"name":"pred_boxes",…}],"ms":{"queue":0.1,"infer":11.9,"together":1,"service":14.2}}`

Each output is float32 little-endian at `payloadStart + offset` (always a multiple of 8, so a `Float32Array`
view needs no copy). The outputs are the model's own, unchanged, so `dfine.js decode()` and `faces.js
decodeYunet()` work on them as they do on ONNX Runtime Web's tensors:

- rfdetr: `dets` [b,300,4] (centre x, centre y, w, h in 0..1), `labels` [b,300,91] (logits; index = COCO
  category id, person = 1)
- dfine: `logits` [b,300,366], `pred_boxes` [b,300,4]
- yunet: `cls_8 cls_16 cls_32 obj_8 obj_16 obj_32 bbox_8 bbox_16 bbox_32 kps_8 kps_16 kps_32`
- sface: `fc1` [1,128]

`ms.together` > 1 means the request ran in one batch with others waiting for the same size; `ms.batch` is the
engine batch it ran in (padding included) and `ms.precision` that engine's precision.

## Control messages (text)

| send                                             | answer                                                     |
|--------------------------------------------------|------------------------------------------------------------|
| `{"type":"ping","id":1}`                         | `{"type":"pong","id":1}`                                    |
| `{"type":"status","id":2}`                       | versions, GPU (nvidia-smi), every engine's state and times, queues, cache size |
| `{"type":"warmup","id":3,"models":["yunet"]}`    | moves those engines to the front of the build queue (retries failed ones); `models` omitted = all |

## Errors (text)

`{"type":"error","id":17,"code":"…","message":"…", …}` — `id` is present when the request's header could be read.

| code            | meaning                                            | what the page should do                         |
|-----------------|----------------------------------------------------|-------------------------------------------------|
| `warming_up`    | that shape's engine is not ready yet (`state`, `ready`, `total`, `retryAfterMs`) | use WebGPU for this request; ask again later |
| `busy`          | queue full or more than 8 open requests on this connection (`retryAfterMs`) | use WebGPU or wait                    |
| `bad_request`   | malformed frame or fields (more than 50: close 1008) | a bug in the page                              |
| `shutting_down` | the service is stopping                            | switch to WebGPU                                 |
| `internal`      | the model run failed                               | use WebGPU for this request                      |

Messages larger than `maxMessageBytes` close the connection with 1009.

## JavaScript sketch (Phase 2 client)

```js
const enc = new TextEncoder();
function frame(header, bytes) {                       // bytes: Uint8Array / Uint8ClampedArray
  const h = enc.encode(JSON.stringify(header));
  const start = Math.ceil((8 + h.length) / 8) * 8;
  const buf = new Uint8Array(start + bytes.byteLength);
  buf.set([0x4e, 0x56, 0x41, 0x31]);                  // "NVA1"
  new DataView(buf.buffer).setUint32(4, h.length, true);
  buf.set(h, 8);
  buf.set(bytes, start);
  return buf.buffer;
}
function read(buffer) {
  const dv = new DataView(buffer);
  const len = dv.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, len)));
  const start = Math.ceil((8 + len) / 8) * 8;
  const out = {};
  for (const o of header.outputs) out[o.name] = { dims: o.shape, data: new Float32Array(buffer, start + o.offset, o.bytes / 4) };
  return { header, out };                             // out.logits.data / out.pred_boxes.data as from ORT Web
}
```
