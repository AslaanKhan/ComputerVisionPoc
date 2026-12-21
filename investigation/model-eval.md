# Person detection on our own CCTV: model evaluation, speed, licences, fine-tuning plan

Date: 21 Dec 2026. PC: RTX 4050 Laptop 6 GB, driver 581.86, ONNX Runtime GPU 1.32 + TensorRT 10.16, the same build the AI service uses.

**Everything ran locally:**
- I used only recordings already on disk and made no contact with any recorder or camera.
- No frame left this PC.
- Frames and labels are in `nvr-lab-testset\eval\`. Scripts are in `nvr-ai-service\eval\`, with their own venv, outside the service's requirements.
- This document contains no pictures.

**Read this first: most accuracy numbers here are scored against *pseudo* ground truth.** That truth is a fusion of three large models (D-FINE X, D-FINE L, RF-DETR L), not human labels. It measures agreement with those teachers, and it favours models from the same families (RF-DETR, D-FINE). The 60-frame human check (§3) is still to do: it is what confirms or corrects the ranking below. **No human-checked numbers exist yet.**

## 1. Answer in short

- **The current lab setup is the main problem, more than the model family.** The lab's whole-frame look runs D-FINE S (Objects365) at **320 × 320**. Against the pseudo-truth it finds only **21 % of people**, with AP50 0.22. It finds 16 % of people in crowded frames and 3 % of the small ones. The same model at 640 finds 60 % (AP50 0.69). The lab's close-up crops make up part of that gap, but only around people it has already noticed.
- **Best switch now:** **RF-DETR Nano at 640 × 640, TensorRT fp16.** The figures below are against the pseudo-truth, compared with D-FINE S Obj365 at 640 fp32:

  | | RF-DETR N @ 640, fp16 | D-FINE S Obj365 @ 640, fp32 |
  |---|---|---|
  | AP50 | 0.83 | 0.69 |
  | Recall | 75 % | 60 % |
  | Recall in crowded frames | 76 % | 59 % |
  | Both people of a close pair found | 64 % | 34 % |
  | Model time | **5.3 ms** | 9.3 ms |

  - Its code and weights are Apache-2.0.
  - **Its fp16 engines must be checked every time one is built.** RF-DETR's fp16 builds varied from build to build (§5): N @ 640 came out exact, but N @ 384 and S @ 640 lost accuracy.
  - The fp32 fallback (19.5 ms) is accurate but slower than today's model.
- **More accuracy, at about twice the cost:**
  - RF-DETR N at 960, fp16: 11.6 ms, AP50 0.86, small-person recall 55 %.
  - RF-DETR S at 960, fp32: AP50 0.89. Not timed in fp16.
- **Strongest non-DETR result:** YOLO26m at 960. Letterboxed to 960 × 544 in fp16 it runs at 6.2 ms with AP50 0.84, and its fp16 is exact. It is also the strongest model that does not share a family with the teachers. It is **AGPL-3.0**, so commercial use needs an Ultralytics Enterprise licence.
- **D-FINE in fp16 is still broken**, even with GridSample kept off TensorRT: AP50 drops from 0.69 to 0.10. D-FINE stays fp32-only.
- **Fine-tuning:** yes, it is worth doing (§7). The short pilot on this PC was **skipped at the user's request**. Training will happen later on a 96 GB card, and §7 has the ready-to-run plan.

## 2. Evaluation set

`nvr-ai-service\eval\sample_frames.py` sampled the set, writing to `nvr-lab-testset\eval\frames\` (frames plus `frames.json`).

- **Source:** every saved 1080p recording in `nvr-lab-findings\video`. Two cameras: Service area (`69ad3db5:1`) and Office Entry (`69ad3db5:16`). Hikvision HEVC, 1920 × 1080, decoded with PyAV's bundled FFmpeg (no system install).
- **What is on disk is less than "several hours".** It is about **48 minutes of 1080p video in total** (about 23 + 25 min), all from **one late morning (10:56–12:54 IST on 21 Dec)**. So there is no time-of-day spread, no night/IR and no other cameras.
  - This is the biggest limitation of the set.
  - The three 640 × 360 test clips were skipped.
- **Sampling:** **440 frames**, 220 per camera, at least 3 s apart.
  - One candidate per second was weighted by the person sightings the lab logged at that moment: crowded (≥ 4) ×8, some people ×3, empty ×1.
  - Media time was mapped to wall-clock time by stretching it over each recording's span, because the recorder dropped frames.
- **Split for fine-tuning:** each camera's last ~30 % of sampled time is the test block, 132 frames. 304 frames are for training. 4 "guard" frames within 20 s of the boundary are never trained on.

What the pseudo-truth contains (frame counts are of 440):

| | Service area | Office Entry | All |
|---|---|---|---|
| People (sure) | 236 | 1,366 | 1,602 |
| Unsure ("ignore" regions) | 106 | 2,231 | 2,337 |
| Median person height | 517 px | 122 px | 135 px |
| Small people (< 64 px tall) | 0 | 202 | 202 |
| Crowded frames (≥ 4 people) | 6 | 202 | 208 |
| Empty frames | 32 | 0 | 32 |
| Pairs of people standing close | 71 | 1,032 | 1,103 |

The two cameras are very different:
- **Service area:** 1–2 large people close to the camera.
- **Office Entry:** an open office seen from high up. Many people sit at desks, partly hidden by monitors and chair backs, and they are small. This is where every model struggles.

There are only 32 empty frames, so the false-alarm-per-empty-frame figures rest on few frames.

### How the pseudo ground truth was made

Script: `fuse_teacher.py`, output `nvr-lab-testset\eval\truth-pseudo.json`.

1. **Three teachers, run on ONNX Runtime CUDA in fp32:**
   - D-FINE X Obj365→COCO (COCO AP 59.3), weight 2;
   - RF-DETR Large (AP 56.5), weight 2;
   - D-FINE L Obj365→COCO, weight 1.
2. **Each teacher looked at the whole frame and at 2 × 2 overlapping tiles** (60 % of the frame each), so small people get more pixels. A tile box touching an inner tile edge is dropped, because it is a person cut by the tile.
3. **Per teacher, the whole-frame and tile boxes are joined** with weighted box fusion (WBF), taking the max score.
4. **Across teachers, WBF averages the scores.** A person seen by only one teacher therefore scores lower.
5. **Each fused box is then classed by score:**
   - score ≥ 0.50: a **person**;
   - score 0.25–0.50: **unsure**, scored as an *ignore* region (a detection there counts neither as right nor as wrong);
   - shorter than 16 px: ignore.

   Unsure boxes mostly inside a sure box or a bigger unsure box were dropped as parts or duplicates (1,454 of them).
6. **What I saw on a few frames locally:** most unsure boxes in Office Entry are real seated people behind monitors. Some are chairs with jackets on them or duplicates. This band is exactly what the human check must settle.

## 3. Human check: 60 frames ready for the marking page

`fuse_teacher.py` picked the **60 hardest frames**, 30 per camera. "Hardest" means the most unsure boxes plus the most teacher disagreement. They were exported to `nvr-lab-testset\eval\review\` in the format `mark.html` reads and saves:
- `{camera, width, height, savedAt, marks:[{label,x,y,w,h}], checked:["person"]}`, with boxes in 0..1;
- a `source` note saying they are unchecked teacher labels.

Each frame's marks are:
- the teacher's sure people, labelled `person`;
- the unsure ones, labelled **`person?`**.

The list is in `nvr-lab-testset\eval\review-set.json`.

**How to open them.** This is a second, separate lab server on port 8796. It does not touch the running one on 8795; there are no app changes, recording is off and the AI service is not used:

```powershell
cd "<repo folder>\nvr-viewer"
$env:LAB_PORT='8796'; $env:LAB_DATA_DIR='../nvr-lab-testset/eval/review'
$env:LAB_FINDINGS_DIR='../nvr-lab-testset/eval/review-lab'; $env:LAB_WATCH='0'; $env:LAB_AI='0'
node tools/lab/dev-server.js
# then open http://127.0.0.1:8796/nvr/lab-tools/mark.html  (Ctrl+C in that window stops it)
```

I started this server once to check it: it listed the 120 files and served `mark.html`. Then I stopped it. It uses `nvr-lab-testset\eval\review-lab\` as an empty findings folder of its own.

**What to do on each frame:**
1. Delete wrong boxes: click a box, then press Delete.
2. Draw any missed person.
3. For each `person?` box, either type `person` in the label box (it is a person) or delete it.
4. Click **Save**.

A `person?` left in place stays an "ignore" region; it is not counted either way. Saving adds `markedAt`, and only frames with `markedAt` count as human-checked. Then run:

```powershell
cd "<repo folder>\nvr-ai-service\eval"
.venv\Scripts\python.exe evaluate.py --truth human     # every model on the checked frames only
```

**Effort:** about **2–2.5 hours** in total.
- Service-area frames: 1–2 people each, about 1 min a frame.
- Office-Entry frames: about 5 sure and 8–10 unsure boxes each, about 3–4 min a frame.

Even 20 checked Office-Entry frames would already show whether the ranking holds.

## 4. Accuracy (pseudo ground truth)

**How models were run:**
- Person class only.
- ONNX Runtime CUDA, fp32, TF32 off.
- Each model family uses its own input handling:
  - **DETRs (D-FINE, RF-DETR, DEIM):** the frame is stretched to a square, as the lab does today.
  - **YOLO and YOLOX/RTMDet:** letterboxed to a square. At "640", a 16:9 frame then has only 360 px of height, against 640 px for a stretched DETR input. That is one reason YOLO needs 960.

**How models were scored:**
- AP is COCO-style (101 points) over all frames.
- The remaining columns are at each model's own best-F1 score threshold (`thr`).
- **Merged pairs:** of pairs of people standing close, the share where one box covers both and neither person is found on their own.
- **Both found:** the share of close pairs where both people are detected.

Merges in that strict sense were rare for every model (0–3 %). The real crowd problem is **losing one person of a close pair**, which is what the "both found" column measures.

### 4a. All 440 frames (main candidates; full table: `nvr-ai-service\eval\results\tables.md`)

| model @ input | AP50 | AP50:95 | recall | small (< 64 px) | crowded (≥ 4) | false alarms / empty frame | both of a close pair found |
|---|---|---|---|---|---|---|---|
| *teacher family, for reference:* D-FINE X Obj→COCO @ 960 | 0.908 | 0.701 | 82 % | 68 % | 84 % | 0 | 72 % |
| RF-DETR M @ 960 | 0.890 | 0.664 | 80 % | 57 % | 82 % | 0 | 76 % |
| RF-DETR S @ 960 | 0.885 | 0.643 | 79 % | 54 % | 80 % | 0 | 74 % |
| D-FINE M Obj→COCO @ 960 | 0.865 | 0.609 | 80 % | 56 % | 81 % | 0 | 67 % |
| RF-DETR N @ 960 | 0.860 | 0.553 | 76 % | 55 % | 78 % | 0 | 70 % |
| YOLO26m @ 960 | 0.839 | 0.614 | 71 % | 46 % | 71 % | 0.03 | 56 % |
| RF-DETR M @ 640 | 0.833 | 0.571 | 75 % | 35 % | 75 % | 0 | 64 % |
| RF-DETR S @ 640 | 0.832 | 0.563 | 76 % | 35 % | 77 % | 0 | 66 % |
| **RF-DETR N @ 640** | **0.831** | 0.514 | 75 % | 38 % | 76 % | 0 | 64 % |
| RTMDet-m person @ 640 | 0.802 | 0.531 | 73 % | 38 % | 72 % | **1.19** | 55 % |
| YOLO11m @ 960 | 0.797 | 0.553 | 71 % | 39 % | 71 % | 0.06 | 53 % |
| YOLO26s @ 960 | 0.793 | 0.554 | 69 % | 28 % | 68 % | 0.06 | 51 % |
| D-FINE M COCO @ 960 | 0.786 | 0.495 | 73 % | 56 % | 75 % | 0 | 53 % |
| RF-DETR M @ 576 (native) | 0.782 | 0.496 | 73 % | 37 % | 73 % | 0 | 60 % |
| YOLO26m @ 640 | 0.771 | 0.540 | 67 % | 24 % | 66 % | 0 | 49 % |
| RF-DETR S @ 512 (native) | 0.747 | 0.446 | 63 % | 16 % | 61 % | 0 | 50 % |
| D-FINE M Obj→COCO @ 640 | 0.737 | 0.519 | 73 % | 51 % | 74 % | 0 | 55 % |
| D-FINE S Obj365 @ 960 | 0.729 | 0.453 | 58 % | 20 % | 57 % | 0.03 | 34 % |
| D-FINE M COCO @ 640 | 0.720 | 0.466 | 67 % | 46 % | 68 % | 0 | 47 % |
| **D-FINE S Obj365 @ 640 (current model)** | 0.692 | 0.450 | 60 % | 38 % | 59 % | 0.03 | 34 % |
| D-FINE S Obj→COCO @ 640 | 0.681 | 0.449 | 63 % | 30 % | 64 % | 0 | 49 % |
| YOLO26s @ 640 | 0.645 | 0.426 | 54 % | 9 % | 52 % | 0.03 | 33 % |
| D-FINE S COCO @ 640 | 0.626 | 0.407 | 58 % | 34 % | 59 % | 0 | 38 % |
| RF-DETR N @ 384 (native) | 0.582 | 0.312 | 46 % | 5 % | 42 % | 0 | 28 % |
| YOLO11s @ 640 | 0.574 | 0.353 | 49 % | 2 % | 46 % | 0 | 24 % |
| YOLOX-s @ 640 | 0.555 | 0.319 | 52 % | 6 % | 50 % | 0 | 28 % |
| DEIMv2 S (DINOv3) @ 640 † | 0.550 | 0.334 | 53 % | 18 % | 52 % | 0 | 31 % |
| DEIMv2 N @ 640 † | 0.536 | 0.304 | 56 % | 20 % | 55 % | 0 | 39 % |
| D-FINE N COCO @ 640 ‡ | 0.499 | 0.276 | 51 % | 17 % | 49 % | 0.03 | 31 % |
| YOLO26n @ 640 | 0.453 | 0.255 | 38 % | 0 % | 34 % | 0 | 14 % |
| YOLO11n @ 640 | 0.421 | 0.249 | 40 % | 2 % | 36 % | 0 | 16 % |
| YOLOX-nano @ 416 | 0.233 | 0.116 | 29 % | 0 % | 26 % | 0 | 10 % |
| **D-FINE S Obj365 @ 320 (the lab's whole-frame look today)** | 0.217 | 0.064 | 21 % | 3 % | 16 % | 0.19 | 4 % |
| RTMDet-nano person @ 320 | 0.215 | 0.116 | 28 % | 0 % | 22 % | 1.03 | 9 % |

Notes on the table:
- **Not every size helps:**
  - At 1280, D-FINE S/M did worse than at 960. They were trained at 640, and position encodings at 2× size drift.
  - YOLO at 1280 helps small people but adds false alarms.
- **† DEIMv2:** the ONNX files are a third-party export (`tatsuyaaaaaaa/deimv2-onnx`), and the results are below what their COCO scores suggest. The input handling may not match. Treat these as inconclusive.
- **‡ D-FINE N:** `onnx-community/dfine_n_coco-ONNX` scored far below D-FINE S here (AP50 0.23), so that export looks broken. The table uses `onnx-community/dfine-nano-coco-ONNX`.
- **YOLO26:** the dynamic ONNX export kept the one-to-many head, so it was scored with NMS at IoU 0.7, not as the NMS-free end-to-end head.
- **RTMDet:** I used mmpose's person detectors (COCO + Objects365 person), not the general RTMDet-tiny/s. Building those needs mmdet/mmcv on Windows. RTMDet-m finds people well, but it has about 1 false alarm per empty frame.

### 4b. Held-out test block (last ~30 % of each camera's time, 132 frames)

The ranking is the same. For example:

| model @ input | AP50 | recall | small | crowded | both of a pair found |
|---|---|---|---|---|---|
| RF-DETR S @ 960 | 0.901 | 81 % | 62 % | 83 % | 76 % |
| D-FINE M Obj→COCO @ 960 | 0.875 | 78 % | 53 % | 79 % | 62 % |
| RF-DETR N @ 640 | 0.852 | 77 % | 38 % | 77 % | 73 % |
| YOLO26m @ 960 | 0.849 | 72 % | 32 % | 71 % | 56 % |
| YOLO26s @ 960 | 0.808 | 63 % | 18 % | 58 % | 34 % |
| D-FINE S Obj365 @ 640 (current) | 0.593 | 50 % | 24 % | 42 % | 16 % |
| D-FINE S Obj365 @ 320 (lab today) | 0.259 | 22 % | 0 % | 11 % | 0 % |

## 5. Speed and fp16 correctness (TensorRT through ONNX Runtime, as the service does)

**How the service runs models, reproduced here:**
- Scripts `run_onnx.py`, `bench_all.sh` and `bench_more.sh`.
- They run on the **service's own interpreter and DLLs** (read-only), with:
  - one session (one TensorRT engine) per input shape;
  - TF32 off;
  - engine and timing caches in `nvr-ai-service\eval\cache\`;
  - GridSample kept off TensorRT for D-FINE, DEIM and RF-DETR, as in `nvr_ai/runtime.py`.

**How it was timed:**
- 300 runs after 30 warm-up runs, batch 1, a float32 input copied in each time. Times are p50 milliseconds of `session.run`.
- The GPU was otherwise idle (the AI service was stopped).
- The WebSocket round trip and the lab's pre- and post-processing come on top, as in the service's own benchmark: 640 D-FINE runs 9.6 ms in the model and 19 ms round trip.

**Parity check (as asked):** every timed model was run on the **processor (ORT CPU fp32)** and on **TensorRT fp32 and fp16**, on the same 30 busiest frames.
- For every CPU box with score ≥ 0.3, I compared the best-matching TRT box: mean and worst IoU, and "boxes moved" (IoU < 0.9).
- The fp16 engines were also scored on all 440 frames.

| model @ input | TRT fp32 ms | TRT fp16 ms | fp32 vs CPU: mean / worst IoU, moved | fp16 vs CPU: mean / worst IoU, moved | AP50 fp32 → fp16 | cameras at lab mix* (fp32 / fp16) |
|---|---|---|---|---|---|---|
| D-FINE S Obj365 @ 320 (lab today) | 5.75 | 5.50 | 1.000 / 1.000, 0 of 151 | **0.47 / 0.20, 151 of 151** | 0.217 → **0.006** | 26 / – |
| D-FINE S Obj365 @ 640 (current) | 9.32 | 6.12 | 1.000 / 1.000, 0 of 454 | **0.11 / 0.00, 440 of 454** | 0.692 → **0.098** | 18 / – |
| D-FINE S COCO @ 640 | 7.79 | not built | 1.000 / 1.000, 0 of 505 | – | – | 21 / – |
| D-FINE M COCO @ 640 | 12.06 | not built | 1.000 / 1.000, 0 of 506 | – | – | 14 / – |
| D-FINE M Obj→COCO @ 640 | 12.11 | not built | 1.000 / 1.000, 0 of 460 | – | – | 14 / – |
| D-FINE M Obj→COCO @ 960 | 25.17 | not built | 1.000 / 1.000, 0 of 345 | – | – | 7 / – |
| RF-DETR N @ 384 | 6.73 | 2.92 | 1.000 / 1.000, 0 of 246 | 0.90 / 0.60, 94 of 246 | 0.582 → 0.477 ✗ | 23 / (42) |
| RF-DETR S @ 512 | 12.22 | 4.42 | 1.000 / 1.000, 0 of 180 | 0.989 / 0.85, 2 of 180 | 0.747 → 0.751 ✓ | 14 / 32 |
| RF-DETR M @ 576 | 16.08 | 5.38 | 1.000 / 0.999, 0 of 229 | 0.94 / 0.41, 28 of 229 | 0.782 → 0.766 ~ | 11 / (28) |
| **RF-DETR N @ 640** | 19.54 | **5.29** | 1.000 / 0.996, 0 of 194 | **0.989 / 0.91, 0 of 194** | **0.831 → 0.832 ✓** | 9 / **28** |
| RF-DETR N @ 640, all in TRT (GridSample too) | 19.05 | – | 1.000 / 0.996, 0 of 194 | – | – | 9 / – |
| RF-DETR S @ 640 | 20.09 | 5.73 | 1.000 / 0.984, 0 of 199 | 0.94 / 0.55, 25 of 199 | 0.832 → 0.787 ✗ | 9 / (26) |
| RF-DETR M @ 640 | 20.37 | 5.90 | 1.000 / 0.992, 0 of 210 | 0.95 / 0.66, 22 of 210 | 0.833 → 0.818 ~ | 9 / (26) |
| RF-DETR N @ 960 | 64.84 | 11.63 | 1.000 / 0.998, 0 of 167 | 0.988 / 0.89, 2 of 167 | 0.860 → 0.859 ✓ | 3 / 15 |
| YOLO26n @ 640 | 3.50 | 2.87 | 1.000 / 1.000, 0 of 76 | 0.998 / 0.96, 0 of 76 | 0.453 → 0.452 ✓ | 38 / 43 |
| YOLO26s @ 640 | 6.11 | 4.66 | 1.000 / 1.000 | 0.998 / 0.98, 0 of 95 | 0.645 → 0.645 ✓ | 25 / 31 |
| YOLO26s @ 960 (square) | 11.62 | 5.27 | 1.000 / 1.000 | 0.998 / 0.96, 0 of 127 | 0.793 → 0.793 ✓ | 15 / 28 |
| YOLO26s @ 960 × 544 (letterbox) | 7.26 | 3.54 | same model | same model | same as above | 22 / 37 |
| YOLO26m @ 640 | 13.04 | 4.49 | 1.000 / 1.000 | 0.997 / 0.87, 1 of 129 | 0.771 → 0.771 ✓ | 13 / 32 |
| YOLO26m @ 960 (square) | 27.51 | 9.05 | 1.000 / 1.000 | 0.998 / 0.96, 0 of 165 | 0.839 → 0.837 ✓ | 6 / 18 |
| YOLO26m @ 960 × 544 (letterbox) | 16.34 | 6.16 | same model | same model | same as above | 11 / 25 |
| YOLO11s @ 640 | 5.76 | 3.12 | 1.000 / 1.000 | 0.997 / 0.94, 0 of 124 | 0.574 → 0.574 ✓ | 26 / 41 |
| YOLOX-s @ 640 | 5.54 | 2.69 | 1.000 / 1.000 | 0.998 / 0.91, 0 of 157 | 0.555 → 0.555 ✓ | 27 / 45 |
| RTMDet-m person @ 640 | TRT build fails (the mmdeploy end2end graph has its own NMS); needs a re-export | | | | | |

\* **"Cameras at lab mix"** is an assumption I chose; the lab has no fixed mix:
- per camera per second: **4 whole-frame detector looks**, plus faces at about 7 ms (one YuNet look and two SFace reads, using the service's measured times);
- at most 80 % of the GPU used.

So cameras = 800 / (4 × model ms + 7). It counts GPU time only. Numbers in brackets are for fp16 engines that failed the parity check.

**What the parity runs show:**
- **TensorRT fp32 is correct for every model** once GridSample is kept off TensorRT for D-FINE: mean IoU ≥ 0.9999 against the CPU.
- **RF-DETR fp32 was also correct with GridSample left inside TensorRT**, and no faster (19.05 against 19.54 ms). So it is D-FINE's GridSample that breaks in TensorRT, not GridSample in general.
- **D-FINE fp16 is unusable** (AP50 0.69 → 0.10), as seen before. fp16 engines were not built for the other D-FINE models.
- **RF-DETR fp16 is unreliable from build to build.**
  - N @ 640, S @ 512 and N @ 960 matched the CPU, and their AP did not change.
  - N @ 384 and S @ 640 lost 4–10 AP50 points.
  - So **every RF-DETR fp16 engine needs this parity check before it is trusted**: run `run_onnx.py --provider cpu/trt16 --names results/parity-frames.json` and then `parity.py`. The service would need the same gate, or fp16 with specific layers pinned to fp32.
- **YOLO, YOLOX: fp16 is safe** (AP unchanged).
- **Engine build time:** fp16 engines took 1–4 min (YOLO, RF-DETR), and up to 7 min for D-FINE with its CUDA-side GridSample pieces. This is once per shape; later starts load the cache.

## 6. Licences

| model | code | weights | training data of those weights | commercial use |
|---|---|---|---|---|
| **D-FINE S Obj365 (current)** | Apache-2.0 | Apache-2.0 (ustc-community) | **Objects365** | **Unclear: Objects365's terms are described as research-only/non-commercial by secondary sources.** No official licence text was found |
| D-FINE N/S/M **COCO** | Apache-2.0 | Apache-2.0 | COCO (annotations CC BY 4.0; images under their Flickr licences) + HGNetv2 backbone pretrained on ImageNet | OK in common practice (attribute COCO). The ImageNet-pretrained backbone is the usual grey zone everyone accepts |
| D-FINE S/M/L/X **Obj365→COCO** | Apache-2.0 | Apache-2.0 | Objects365 pretraining, then COCO | **Same Objects365 question** |
| **RF-DETR N/S/M/L** | Apache-2.0 | Apache-2.0 | DINOv2 backbone (Apache-2.0) and COCO. The RF-DETR paper uses **Objects365 pretraining**; Roboflow does not say per checkpoint whether N/S/M used it | Licence OK. **Assume the Objects365 question applies** until Roboflow confirms. XL/2XL use the Platform Model License (not evaluated) |
| **Ultralytics YOLO11 / YOLO26** | **AGPL-3.0** | **AGPL-3.0** | COCO | **Blocked for closed commercial use without an Ultralytics Enterprise licence**, which also covers fine-tuned weights. AGPL also reaches networked use |
| YOLOX | Apache-2.0 | Apache-2.0 | COCO | OK |
| RTMDet person (mmpose) | Apache-2.0 | Apache-2.0 | COCO + **Objects365** person | Objects365 question |
| DEIMv2 N (HGNetv2) | Apache-2.0 | Apache-2.0 | COCO | OK (but the export used here is third-party) |
| DEIMv2 S (DINOv3) | Apache-2.0 | DINOv3 backbone under Meta's **custom DINOv3 License** | COCO + DINOv3 (LVD-1689M) | Commercial use allowed under its own terms (no military or weapons use, and the licence must be passed on). Needs a legal read |
| YuNet / SFace (unchanged) | MIT / Apache-2.0 | same | | OK |

**Datasets for training our own model:**

| dataset | terms | commercial use |
|---|---|---|
| COCO | annotations CC BY 4.0; images keep their Flickr licences | Usable with attribution |
| Open Images V7 | annotations CC BY 4.0; images listed as CC BY 2.0 | Usable with attribution |
| Objects365 | research/non-commercial per secondary sources | **Unclear: avoid for training** |
| CrowdHuman, MOT17/20 | **non-commercial** | **Do not use** |
| Our own footage | ours | Usable, subject to our privacy and consent obligations for the people filmed |

**Bottom line:**
- The only candidates with no open question are the **COCO-only Apache models**: D-FINE N/S/M COCO, YOLOX and DEIMv2-N.
- **RF-DETR and the current model share the Objects365 question.** Fine-tuning does not remove it, because the starting weights still carry it.
- If that matters commercially, the cleanest route is to fine-tune a COCO-only base (D-FINE M COCO, or RF-DETR from its DINOv2 backbone once its checkpoint provenance is confirmed) on COCO + Open Images + our own frames.

## 7. Fine-tuning: can we train our own? Yes. Plan for a 96 GB card

**No pilot run here: the user skipped it.** The pilot numbers (before and after) therefore do not exist. Training data prep is done and was checked: `make_trainset.py` builds the YOLO and COCO layouts in `nvr-lab-testset\eval\trainset\`. `train_pilot.py` is written for both RF-DETR and Ultralytics, but **it has not been run**: expect small fixes on its first run.

**Why it should pay off:**
- The gap is domain-specific: seated people behind monitors, seen from high up, small, with HEVC softness. COCO has few people like that, and that is where every model loses recall (Office Entry: 1,366 sure and 2,231 unsure people in 220 frames).
- The teacher ensemble at 960 reaches about 82–85 % recall where RF-DETR N @ 640 reaches 75 %. Distilling the teachers plus human corrections into the small model should close much of that gap.
- **I expect roughly +5 to +15 AP50 points on our cameras for N/S-size models.** This is an expectation, not a measurement. The human-checked test frames (§3) are what will measure it.

### Base models to train, in order

1. **RF-DETR N at 640.** This is the deploy target: 5.3 ms in fp16 if the parity check passes. Start from the COCO checkpoint.
2. **RF-DETR S at 640, and RF-DETR N at 960.** These are accuracy variants for busy cameras.
3. **D-FINE M COCO at 640/960.** This is the licence-clean alternative (no Objects365), runnable in fp32 only. It needs the D-FINE repo's trainer, not written yet.
4. Optional, only if AGPL or an Enterprise licence is acceptable: **YOLO26s/m at 960**. These have the easiest trainer (Ultralytics) and safe fp16.
5. Optional: fine-tune a teacher (RF-DETR L at 704–896) on the reviewed frames first, then re-label all frames with it. Better pseudo-labels lift every student.

### Data

**Our frames:**
- The current 304 training frames cover one late morning and two cameras. That is enough to prove the pipeline, but not enough to train on.
- For a real run, sample **1,500–3,000 frames** from at least 7 days, day and night (IR), and **every camera the lab will watch**. Re-run `sample_frames.py` on more recordings.
- Label them with the teachers (`run_onnx.py … --tiles 2` for the three teachers, then `fuse_teacher.py`).
- Have a person review only the frames where the teachers disagree or are unsure: about 20–30 %, so **300–900 frames at about 2 min each, about 10–30 h of marking**. The rest train on pseudo-labels.
- **Keep the 60 review frames (and the test block) out of training**: they are the measuring stick.

**Public data (allowed commercially):**
- COCO 2017 person images, about 64 k;
- Open Images V7 person boxes, sample 30–50 k;
- each epoch: our frames oversampled ×4 plus about 20 k public images, so the model keeps its general person sense.
- No CrowdHuman, no MOT, no Objects365.
- Merging public data needs one more prep step, not written yet: COCO-person and OI-person to the same COCO/YOLO layout.

**Augmentations for CCTV:**
- scale 0.5–1.5 and random crops/tiles (small people);
- horizontal flip, but no vertical flip;
- rotation ±5°, mild perspective;
- brightness, contrast and gamma, low-light, and grey 20 % (IR night);
- Gaussian noise;
- JPEG/HEVC-like compression at quality 20–60;
- down-then-up scaling (sub-stream softness);
- Gaussian and motion blur, kernel 3–9;
- for YOLO, mosaic, closed for the last 5 epochs.

Ultralytics has most of these built in. RF-DETR needs them added to its dataset transforms.

### Sizing on a 96 GB Blackwell card (estimates: measure the first epoch before trusting them)

| model | input | batch (no accumulation) | epochs | images / epoch | expected time |
|---|---|---|---|---|---|
| RF-DETR N | 640 | 32–48 | 40–60 | ~30 k (our ×4 + 20 k public) | ~3–5 h |
| RF-DETR S | 640 | 32 | 40–60 | ~30 k | ~5–7 h |
| RF-DETR N | 960 | 16–24 | 40 | ~30 k | ~7–10 h |
| D-FINE M COCO | 960 | 16–24 | 36–72 (its schedule) | ~30 k | ~8–12 h |
| YOLO26s / m | 960 | 64 / 32 | 100 | ~30 k | ~4–6 h / ~7–9 h |
| Our frames only (quick test) | 640 | 32 | 30 | ~3 k | well under 1 h per model |

`train_pilot.py` takes `--batch`, `--epochs`, `--imgsz` and `--workers`; set `--workers 8–16` on a server. For example:

```bash
python train_pilot.py rfdetr --base RFDETRNano --imgsz 640 --batch 32 --epochs 50 --workers 12
```

The 4050 here (6 GB, shared with the AI service) is fine for scoring but not for this. At best it could do RF-DETR N @ 640 at batch 2–4 with gradient accumulation, and only with the service stopped. That was not measured.

### What to copy to the training machine

**Without asking:** the scripts in `nvr-ai-service\eval\` (`*.py`, `*.sh`, no `.venv`/`cache`/`exports`/`weights`) and the public datasets, which can be downloaded there directly.

**Only with the user's explicit approval:** `nvr-lab-testset\eval\trainset\`. It holds frames of real people; there are no face crops, only whole frames. If approved:
- copy it encrypted;
- keep it off shared storage;
- delete it there after training.

Bring back only checkpoints and ONNX files.

**If the user does not approve copying frames:**
1. Train on public data only on the big card.
2. Then fine-tune on our frames here on the 4050 for a few epochs, with the service stopped, or on any other machine that is allowed to hold the frames.

**Afterwards:** score with `run_onnx.py <ft-model> --provider cuda` and `evaluate.py --split test`, and `--truth human` once the review is done. Run the fp16 parity check before any switch.

## 8. Next steps

1. **User: check the 60 review frames** (§3, about 2–2.5 h; even the 30 Office-Entry frames alone help). Then run `evaluate.py --truth human` to confirm or correct the ranking. This matters most for RF-DETR against YOLO26, because the pseudo-truth favours the DETR family.
2. **Switch the lab's whole-frame look away from D-FINE S @ 320.** Most of the loss is there.
   - The cheapest immediate step needs no new model: D-FINE S @ 640 fp32 at 9.3 ms, recall 21 % → 60 %.
   - **The recommended step:** RF-DETR N @ 640 with an fp16 engine that passes the parity check (5.3 ms, recall 75 %). If no fp16 build passes, use RF-DETR N @ 640 fp32 (19.5 ms, about 9 cameras at the assumed mix) or RF-DETR S @ 512 fp16 (4.4 ms, AP50 0.75).
   - This is a service change: a new model spec, RF-DETR input handling (ImageNet mean/std, `dets`/`labels` outputs, 91 classes with person = 1), and an fp16 parity gate on engine build. Plan it in the service, not here.
3. **Decide on the Objects365 question** (legal), because it affects both the current model and RF-DETR. If it is a blocker, go with D-FINE M COCO (fp32) now, and fine-tuning later from a COCO-only base.
4. **Collect more footage before training:** more days, night/IR, all lab cameras. Then pseudo-label, review the disagreements, and train on the 96 GB card per §7.
5. **If the AGPL route is acceptable (Enterprise licence),** YOLO26m @ 960 × 544 fp16 (6.2 ms, AP50 0.84, fp16-safe) is the simplest high-accuracy option and the easiest to fine-tune.

## 9. Integrated (service and lab, 21 Dec 2026)

RF-DETR Nano is now the AI service's default detector, and the lab's default whole-picture look (details,
settings and full tables: `nvr-ai-service\README.md`).

- **Models in the service:** RF-DETR N @ 640 (batch 1/2/4/8, default), RF-DETR N @ 960 (batch 1, "accurate";
  bigger 960 batches do not fit the 6 GB card), D-FINE S @ 320/640 (fallback). The lab's "Detector" list
  picks one; WebGPU still works without the service (D-FINE stands in if RF-DETR cannot load there).
- **Precision: fp32.** The fp16 engines failed the parity gate (mean IoU ≥ 0.99 against ONNX Runtime CPU
  fp32 on the 30 parity frames, AP50 drop ≤ 0.5 point on the 440 frames). AP50 held, a few boxes moved:

  | engine | mean IoU | AP50 CPU → fp16 |
  |---|---|---|
  | N 640×1 (2 builds) | 0.9872 / 0.9872 | 0.831 → 0.832 |
  | N 640×8 | 0.9873 | 0.831 → 0.832 |
  | N 960×1 | 0.9869 | 0.860 → 0.860 |

  §5's fp16 build of N @ 640 measured 0.9887 with the same check; its ✓ was for AP50 only, so "came out exact"
  above overstates it. Keeping parts in fp32 (layer norms, attention, exp, box head) reached at most 0.9897.
- **GridSample:** RF-DETR's graph has 2 GridSample nodes; they run on CUDA, TF32 off, as for D-FINE. fp32
  parity through the service: mean IoU ≥ 0.9988 per picture, lowest box 0.995, at 640 ×1/2/3/4/8 and 960×1.
- **Speed (service, fp32):** RF-DETR 640 about 23 ms a picture, 41–42 pictures/s at batch 1, 4 or 8 (the card
  is full already at batch 1, so batching does not add throughput); 960: 74 ms, 13 pictures/s. D-FINE 640 for
  reference: 12 ms, 67 pictures/s. Faces on costs about 2 %.
- **Cameras at about 70 % card busy (RF-DETR 640 fp32, through the lab's client):** **16 cameras at 2 looks/s,
  8 at 4 looks/s** (asked → answered p50 35 ms). At 960: about 4 and 2. This agrees with §5's estimate (about 9 cameras
  at 4 looks/s with faces at 80 % busy, from 19.5 ms): measured under load it is about 23 ms a picture.
- **Correction to §1:** the lab code as found had no 320 whole-frame look; whole-picture looks (crowd look,
  room scan) already ran D-FINE S at 640. 320 was used only for the quick close-ups of people already
  followed. The 320 numbers in §1 therefore describe the close-ups' model size, not the whole-frame look.
- **Engines:** first builds 18–35 s each (fp32); warm start of all 9 default engines 14 s; the service uses
  about 3.8 GB of GPU memory.

### 9a. Switched to fp16 under the approved gate (21–22 Dec 2026)

The user approved fp16 for RF-DETR N under a new gate (2026-12-21), replacing "mean IoU ≥ 0.99". Against
ONNX Runtime CPU fp32, all of these must hold:
- AP50 drop ≤ 0.5 point on the 440 frames;
- at the lab's people scores (0.45 shown, 0.5 tracked), recall no more than 0.5 point lower;
- at those scores, the false-positive share no more than 0.5 point higher;
- mean box IoU ≥ 0.98 on the 30 parity frames.

**All five shapes pass**, and the service now runs them in fp16 (`NVR_AI_RFDETR_PRECISION=fp32` switches them all back):

| engine | mean IoU | AP50 | recall @0.45 | FP share @0.45 | recall @0.5 | FP share @0.5 |
|---|---|---|---|---|---|---|
| 640×1 | 0.9872 | 0.831 → 0.832 | 57.6 → 58.1 % | 4.6 → 4.4 % | 53.8 → 54.1 % | 3.0 → 3.1 % |
| 640×2 | 0.9874 | 0.831 → 0.832 | 57.6 → 57.6 % | 4.6 → 4.9 % | 53.8 → 53.8 % | 3.0 → 3.4 % |
| 640×4 | 0.9866 | 0.831 → 0.834 | 57.6 → 58.0 % | 4.6 → 4.2 % | 53.8 → 54.0 % | 3.0 → 3.2 % |
| 640×8 | 0.9873 | 0.831 → 0.832 | 57.6 → 57.9 % | 4.6 → 4.3 % | 53.8 → 54.1 % | 3.0 → 3.0 % |
| 960×1 | 0.9869 | 0.860 → 0.860 | 58.4 → 58.1 % | 3.1 → 3.3 % | 53.4 → 53.7 % | 2.2 → 2.2 % |

The closest margins:
- 640×2's false-positive share rises 0.3 and 0.32 point;
- 960×1's recall at 0.45 drops 0.31 point.

The recall figures are at the lab's own score thresholds, so they read lower than §1's recall, which is measured at another operating point.

**Speed (service, fp16):**
- RF-DETR 640 runs at 7.8–9.4 ms a picture under load; one client gets 75–92 pictures/s through (fp32: 42).
- RF-DETR 960 runs at 19 ms a picture, 41 pictures/s (fp32: 13).
- The service needs about 1.8 GB of GPU memory, down from 3.8 GB.

**Cameras through the lab's client:**
- RF-DETR 640 fp16 handles about **36 cameras at 2 looks/s** (p50 35 ms, p95 78 ms) and about **18 cameras at 4 looks/s** (p50 29 ms, p95 108 ms).
- At those loads the card is only about 50 % busy. The limit is moving 1.6 MB pictures to the service (about 80–90 pictures/s at most), not the GPU, so the "70 % GPU" point is not reached.
- fp32 was 16 and 8.
- A repeat later that night failed: the PC ran out of RAM (other programs), and the service process died during that run.

## Files

- **Scripts** (`nvr-ai-service\eval\`):
  - `sample_frames.py`, `fetch_models.py`, `run_onnx.py` (run with `..\.venv\Scripts\python.exe`);
  - `fuse_teacher.py`, `evaluate.py`, `metrics.py`, `parity.py`, `make_tables.py`;
  - `make_trainset.py`, `train_pilot.py`;
  - `run_candidates.sh`, `bench_all.sh`, `bench_more.sh`.
  - The eval venv is `eval\.venv` (torch 2.11 cu128, ultralytics 8.4, rfdetr 1.13, transformers 5.27). `eval\ortextra` holds Pillow for the service interpreter.
- **Results, numbers only** (`nvr-ai-service\eval\results\`):
  - `accuracy-pseudo-all.json`, `accuracy-pseudo-test.json`, `accuracy-pseudo-all-trt16.json`;
  - `bench.jsonl`, `parity.json`, `tables.md` (full tables);
  - run logs.
- **Pictures and labels** (`nvr-lab-testset\eval\`, about 0.7 GB):
  - `frames\` (440 JPEGs and `frames.json`);
  - `preds\` (boxes per model);
  - `truth-pseudo.json`;
  - `review\` (60 frames for marking) and `review-set.json`;
  - `review-lab\` (the second lab server's empty findings folder);
  - `trainset\` (YOLO and COCO layouts; unsure people greyed out in training copies).
  - No crops were written anywhere else.
- **Disk outside the test set:**
  - `nvr-ai-service\eval\cache` 2.5 GB (TensorRT engines), `exports` 1.6 GB, `weights` 2.3 GB, `.venv` several GB;
  - model downloads in `%USERPROFILE%\.cache\huggingface` and `\.cache\roboflow`.
  - All of it can be deleted when no longer needed.
