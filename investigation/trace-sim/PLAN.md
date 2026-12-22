# Cross-camera tracing simulation: plan (phase 1)

Internal research on this PC only. Pictures, video, crops and faces stay in
`nvr-lab-testset\trace-sim\` (never committed, zipped or uploaded). This folder holds text and numbers only.
Scripts: `nvr-ai-service\eval\trace\`.

## 1. What phase 1 found

### Recorder and app (checked, not assumed)
- **Deployed VM app** (`nvr-viewer:latest`, built 2026-12-21 11:48 UTC) is **older than** `1a9dd73`:
  its recording routes have no `quality` parameter and `src/clips/export-watch.js` (the loop fix `0bcdcab`) is absent.
  Export limits there: 30 min per export, 4 exports at once.
- **No faster-than-real-time download.** The ISUP playback input is `ffmpeg -re ...` (deployed and local), so an
  export takes as long as the footage. "Save and play at any speed" (`1a9dd73`) exports at 1x and plays the saved MP4
  at 1/8x-8x in the browser. Fast-forward is therefore only a property of **our local processing** of
  downloaded MP4s (measured in phase 2).
- **No sub stream over ISUP.** `playbackSource` ignores `quality` on the ISUP route (only a directly reached
  Hikvision can play track `<n>02`). All cameras download as main stream (1920x1080 HEVC, about 1.6 Mbit/s each,
  from the 10 s clips: about 2 MB per 10 s).
- **Recording is continuous** on every camera (ISAPI search type `continuous`, 00:00-23:58 on 21 Dec), so there is
  no motion index to find busy minutes.
- **Main Entry (cam 7) did not record on 21 Dec until 20:09 IST** (collector: 0/8 on 20 Dec, 0/5 on 21 Dec;
  search confirms). It is left out. It is the outside view of the same turnstile (people leaving face it).
- VM disk 24 GB free at 18:24 UTC.

### Camera views (from the 10 s clips; my reading of the pictures, to be confirmed by the learned map)
| Cam | Name | What it sees | Role on paths |
|---|---|---|---|
| 17 | Lift Area | lift lobby and stairwell, outside the office | arrival / leaving, before cam 7 |
| 7 | Main Entry | turnstile and guard desk **from the lobby side** | (not recorded today) |
| 1 | Service area | the same eSSL turnstile **from inside**, looking down; reception desk at left | **entrance gallery** (faces walking in) |
| 16 | Office Entry | lounge with green carpet and bean bags, open desks behind | first camera inside |
| 18 | "Conference Room" | large open desk bay (busy) | work area |
| 20 | HR | open bay with a long desk run | work area |
| 13, 22 | Conference Room Outside | open desks; 13 sees a walkway at the far left | work area / transit, may overlap each other |
| 15 | Outside Washroom | open desks in front of the washroom | transit (washroom trips) |
| 4 | Pentry Area | corridor with glass cabins and water cans | lunch / water trips |
| 2 | Outside Sales Cabin | two busy desk rows | work area |
| 10 | Sales Cabin | desk bay (empty at noon) | work area |
| 8 | Accounts | small accounts cabin | endpoint |
| 25 | Conference Room | real conference table | endpoint (meetings) |
| 11, 5, 26, 27 | Meeting Room 2, Camera 01, CP IP Cam x2 | small cabins | endpoints |
| 19, 9 | Server Room, B Block 2 | server room, empty corridor/doors | rare |

A hand-made camera map already exists (`nvr-lab-testset\camera-map.json`, saved 21 Dec 09:50 UTC):
1-16, 16-8, 1-17, 17-19, 16-18, 8-20, 18-10, 10-2, 2-26, 15-13, 4-15, 13-25. It is used as a **prior to test**,
not as truth; phase 2 learns links from the footage and reports where they agree.

### Memory on this PC
From 18:30 to about 18:45 UTC the PC ran out of memory because of another project's pytest run, not ours. Two
collector jobs failed with MemoryError; the coordinator restarted the collector at 18:45 UTC. Phase 1 resumed when
about 9 GB was free. Phase 2 stops if free RAM falls under 2 GB.

## 2. Downloads

Script: `nvr-ai-service\eval\trace\trace_download.py` (reuses `collect\vm.py`; same API calls as the collector:
export, stop, download, delete). Behaviour:
- refuses to start while `playback_collect.py` runs (its PID file and process); started only after it has ended;
- at most **3 exports at once**, one per camera, each on its own SSH tunnel (ports 18791-18793);
- **loop workaround:** each export asks for the window + 4 min (at most 30 min) and is stopped once the wanted
  length has run (+25 s start slack), so the playback never reaches its end;
- after every export: recorder health must be `online` and the VM must have at least 5 GB free, else it stops;
- every export is deleted from the VM after download or on failure; anything left is listed in
  `trace-sim\state\download-inflight.json` and removed by the next run;
- resumable (`trace-sim\state\download-done.jsonl`), stoppable (`trace_download.py --stop`).

**Day:** 2026-12-21 (Monday). **Windows (IST), 25 min each:**
- W1 arrival 09:55-10:20
- W2 lunch 13:20-13:45
- W3 leaving 19:30-19:55

Chosen from a CPU survey of the collected stills (RF-DETR N 640 on CPU, people with score >= 0.5, first still of
each 10 s clip, weekdays 14-18 and 21 Dec; table in `trace-sim\survey.json` on the PC). Mean people per still:
- the big desk bays fill between 09:00 and 11:00 (cam 18: 1.0 at 9h, 6.3 at 10h, 8.0 at 11h; cam 2: 1.0, 7.0, 12.0);
- the Service area is busiest at 13-14h (3.0, 4.0 per still) and at 20h (4.0), when the bays empty
  (cam 18: 5.2 at 19h, 0 at 20h); the Lift Area peaks at 13h and 17h.
The stills are sparse (one 10 s clip per camera per 3 h block per day), so these are estimates. The first window
is checked on arrival and W2/W3 are moved if W1 shows the guesses are off.

**Cameras (10 core, in priority order):** 1, 16, 17, 18, 20, 15, 13, 4, 2, 8.
Growth if it goes well: 22 (overlap with 13), 10, 25, 11, 27, 5.

**Cost:** 30 exports x 25 min / 3 at once = about 4 h 10 min of wall time; about 300 MB per export, about 9 GB in all
on this PC. W1 (10 cameras) is ready about 100 min after the start, so phase 2 can begin on W1 while W2/W3 download.

**Phase 2 finding, Service area (cam 1):** its long ISUP exports loop (the playback restarts every ~40-65 s; a
25-min file held 09:54:59-09:56:04 over and over). Cam 1 is therefore exported as 30 s chunks every 26 s
(`--chunk-cams 1 --chunk-s 30 --chunk-step 26`, 90 s pad, no slack), and a file whose media is shorter than
0.6 x its wall time is marked `looped`. The 4 s overlap between chunks is merged by box overlap in `link.dedupe_chunks`.

**Timing truth:** each MP4's first frame is only near the asked start: a still named 01:08:34.55 from the asked
start shows 01:08:33 on its OSD, so files are off by 1-2 s. Phase 2 aligns every file to the recorder clock from the
burned-in OSD clock (`12-21-2026 Mon HH:MM:SS`, top left, about y 55-100 px; its x position differs per camera):
`trace/osd.py` finds the frames where the seconds digit changes (sub-second phase), and the whole second is read
by eye once per file from a strip of first-keyframe OSD crops.
Cross-camera overlap and walk times depend on this.

### Third-party files downloaded in phase 1 (CPU/network only)
In `nvr-lab-testset\trace-sim\thirdparty\` (own folders, outside the repo). Only torch-tensor weights are loaded
(`torch.load(weights_only=True)` or spandrel's safe loader), and the OSNet model code was read before use (it
imports only torch; its download helper is never called).

| File | Source | SHA-256 |
|---|---|---|
| `torchreid-src/osnet.py`, `osnet_ain.py`, `LICENSE` (MIT) | github.com/KaiyangZhou/deep-person-reid @ `f8cd150fdf77e8d9e1ed143b7f308c2c609ded50` | `c7c1c291...cae`, `a43b4958...d25` |
| `osnet_ain_x1_0_msmt17_combineall.pth` | torchreid model zoo (Google Drive id `1SigwBE6mPdqiJMqhuIY4aqC7--5CsMal`) | `8a07e8da38946f7cee37f4561617bf8b6d2fe8f3a4027852893ea092e46d919f` |
| `osnet_x1_0_msmt17.pth` | torchreid model zoo (id `112EMUfBPYeYg70w-syK6V6Mx8-Qb9Q1M`) | `b7d73dc67c016fd044e4027ff856019496392a7aca8fa0ed56d862a1632c1cf2` |
| `RealESRGAN_x4plus.pth` | github.com/xinntao/Real-ESRGAN release v0.1.0 | `4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1` |
| `GFPGANv1.4.pth` | github.com/TencentARC/GFPGAN release v1.3.0 | `e2cd4703ab14f4d01fd1383a8a8b266f9a5833dacee8e6a79d3bf21a1b6be5ad` |
| `codeformer.pth` | github.com/sczhou/CodeFormer release v0.1.0 | `1009e537e0c2a07d4cabce6355f53cb66767cd4b4297ec7a4a64ca4b8a5684b7` |

Added to the eval venv (`uv pip install --no-deps`, pinned): `spandrel==0.4.2` (MIT), `spandrel-extra-arches==0.2.0`
(MIT code; it loads CodeFormer, whose weights are non-commercial), `einops==0.8.2` (MIT). Nothing else changed.
RF-DETR N for the GPU pass: the PyTorch checkpoint the service's ONNX was exported from
(`~/.cache/roboflow/models/rf-detr-nano.pth`), so detection is the same model in one process with OSNet.

## 3. Phase 2 (after the coordinator's go; GPU)

GPU budget: RTX 4050 Laptop 6 GB, shared with the AI service. Batch sizes kept small; fp16 where the model allows.

1. **Per-camera pass** (`trace/scan.py`): decode each MP4 (PyAV, HEVC), RF-DETR N 640 on every 2nd-5th frame
   (people + bags/laptops/phones), a ByteTrack-style tracker (IoU + Kalman, two-stage high/low score),
   per tracklet: OSNet x1_0 body embedding (torchreid, MSMT17 weights) on 4-8 sharp crops, HSV upper/lower clothes
   histograms (as `lab/appearance.js`), YuNet face + SFace embedding with the lab's quality gates
   (`face-book.js`/`sharpness.js`: size, frontalness, Laplacian sharpness). Measures frames/s against real time for
   (a) detect only, (b) + re-ID, (c) + faces, giving the **fast-forward factor** per camera and the number of cameras
   this GPU can follow live.
2. **Entrance gallery:** Service-area tracklets that cross the turnstile inward; best faces chosen by sharpness and
   angle; identities by clustering SFace (threshold from the lab, about 0.36-0.40 cosine) and joined to the same
   tracklet's body/clothes.
3. **Cross-camera linking:** candidate pairs scored by body cosine + clothes + face (when present) and gated by time
   and the camera map; the map is learned (EM-style) from confident links: transition counts, walk-time
   distribution per edge, and overlap (same person in two cameras within +-1 s). Output: graph PNG/SVG + JSON.
4. **Overlap handoff:** when two cameras hold the same identity at the same time, the tracklets merge and the view
   with the larger, sharper, more frontal crop is chosen as the "clear view".
5. **Traces:** 5-8 random entrance identities (seeded random pick), each traced through W1-W3 in two modes:
   - **Focus:** one target; only cameras the map predicts next (and their time windows) are scanned, only
     candidates near the target's appearance are embedded; nothing else is identified. Reports compute saved.
   - **Full view:** every detection tracked and embedded on every camera; the trace is a query on the full index.
   Per trace: timeline (camera, time range, confidence, cue: face/body/clothes/timing), a contact sheet for a person
   to verify, my own visual check of links (labelled as such), wrong-looking links, gaps, and how far it got.
6. **Search:** "find this person" from one crop (body + face + clothes query over the index) and "find this object"
   (COCO class + colour/appearance embedding of the object crop, e.g. a backpack or laptop). Hits and speed.
7. **Restoration test** (testing only, never for matching): multi-frame fusion of one tracklet's aligned face
   crops, classic unsharp/denoise, Real-ESRGAN x4 (BSD-3), GFPGAN 1.4 (Apache-2.0), CodeFormer (S-Lab licence,
   non-commercial). SFace genuine/impostor score distributions before and after, to show whether the generative
   ones pull different people together. Generative outputs are labelled "AI-enhanced (guessed detail)".
8. **Profile prototype:** a local HTML page for 2-3 traced people (best face, best body, clothes, timeline,
   moment links into the local MP4s). Local files only, in `nvr-lab-testset\trace-sim\profiles\`.
9. **REPORT.md** here: numbers, what failed and why, designs for Focus vs Full view, camera map, overlap handoff
   and search, the cost on this GPU, and every model, licence and training dataset used.

### Models and licences (to be recorded in the report)
| Model | Use | Code licence | Weights / data |
|---|---|---|---|
| RF-DETR N 640 (AI service ONNX) | people/objects | Apache-2.0 | COCO |
| YuNet 2023mar, SFace 2021dec (AI service) | faces | MIT / Apache-2.0 (OpenCV zoo) | WIDER FACE / MS1M-like (see NOTICE-faces.txt) |
| OSNet x1_0 (torchreid) | body re-ID | MIT | MSMT17 / Market-1501: **non-commercial** datasets, testing only |
| Real-ESRGAN | upscaling | BSD-3 | synthetic degradations of DIV2K etc. |
| GFPGAN 1.4 | face restoration | Apache-2.0 | FFHQ (non-commercial CC BY-NC-SA) |
| CodeFormer | face restoration | S-Lab License 1.0, **non-commercial** | FFHQ |

Downloads of third-party weights go to a new folder of their own; Python that reads them runs with `-I`.

## 4. Rules kept
No deploy, no VM/app/config change, no recorder or gateway writes; only the app's export API. The collector,
the lab server (8795) and the AI service are not stopped. VM side effects go to `investigation/vm-footprint.md`;
`/var/lib/docker/volumes/nvr-viewer-data/_data/clips` is checked empty at the end.
