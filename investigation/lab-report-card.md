# AI lab report card: real-browser test, 2026-12-22 (00:19–01:35 IST)

The NVR Viewer AI lab, tested in Brave on this PC against the real NVR app on the AWS VM. Everything ran
locally and was used read-only: there was an SSH port-forward to the app container, and nothing was
written to the recorders, the gateway or the VM.

- **Software:** lab server at `nvr-viewer` `435f8eb` (`npm run lab`, 127.0.0.1:8795); AI service with
  RF-DETR N 640/960 in fp16 on TensorRT, plus YuNet and SFace.
- **Hardware:** RTX 4050 Laptop (6 GB) and 15.8 GB RAM. Another project's footage collector kept
  running the whole time.
- **Time of day:** it was night in India. The office was empty apart from a guard at Main Entry and one
  person at Service area, and most cameras were in IR.
- **What I used for each kind of test:**
  - **Live** (stability, motion, room inventory, capacity): the Motion lab panel on Live, and `watch.html`
    pages.
  - **Daytime people, faces and tracking:** the lab's own recordings from 2026-12-21, about 10:47–12:54,
    played on the Replay page. These were Service area and Office Entry, at 1920×1080.
- **Replay mechanism:** it exists (Replay page → "Run the lab on this video"), but it draws nothing. It only
  shows a one-line status. To judge the overlay, I loaded the lab core on the Replay page's `<video>` with
  a small test harness. The harness:
  - drew the overlay the way the panel does (same `drawOverlay`);
  - logged people every 0.5 s;
  - counted which backend answered;
  - kept the face book empty, so faces saved earlier could not help;
  - blocked every write to the findings.
- **"Play a file as a camera":** this does not exist. `LAB_VIDEO_DIR` only moves the folder that recordings
  are served from. A recording still has to be in the findings database to be played.
- **The 10 s clips** in `nvr-lab-testset/collect/clips/` are not wired into the lab, so I did not use them.
- **People counts are my own visual judgement** from overlay screenshots. The hand-marked set is not done:
  there is 1 marked frame, which `score.html` scores as 1 person missed at night.

## Grades

| # | Area | Grade | One line |
|---|---|---|---|
| 1 | Setup | **A-** | Warm start in 14.5 s on `tensorrt`. All 9 engines are ready and RF-DETR runs fp16 under the gate. |
| 2 | Detection | **B** | Moving people at doors are found well. Problems: groups merge into one box, distant seated people are missed, and the bean bag becomes a "person". 960 was not better. |
| 3 | Tracking | **C** | One person keeps an ID well. In groups, IDs swap and split, at roughly 1.5–2.5 IDs per real person. |
| 4 | Motion layer and room inventory | **B+** | At night it invents nothing and undercounts by about a third. Motion boxes on turnstile arms and shadows are noise. |
| 5 | Faces | **C-** | Good faces group cleanly, but people split into many groups. The biggest saved "face" is a bean bag, and one group mixes a phone, the clock overlay and an ear. |
| 6 | Findings store | **B-** | Saves and stores fine and replay saves nothing. About 75 % of person pictures are usable, and the junk faces are stored too. |
| 7 | Capacity | **B** | The service holds 36×2 (72 answers/s). The browser is the limit: 12 cameras on the main stream run near full rate, and 16 run at half rate. |
| 8 | Reliability | **D** | A tunnel drop recovers by itself. Stopping the AI service mid-run wedges the detection worker until the page is reloaded, with no WebGPU fallback, and memory grows about 80 MB/min. |
| 9 | UX of the lab panel | **C+** | Rich and honest numbers. Replay shows no boxes, the panel covers the picture, and a dead lab still says "running". |

---

## 1. Setup: A-

| step | measured |
|---|---|
| `start.ps1 -Wait 300` (warm cache) | all 9 engines ready in **14.5 s** (18.8 s wall). RF-DETR 640×1/2/4/8 and 960×1 are **fp16**, "passed the parity gate". D-FINE, YuNet and SFace are fp32. |
| GPU memory with the service idle | 2.4 GB used on the card |
| restarts later in the run | 11.0 s and about 14 s to all ready |
| lab server start | instant, clean log (one line, no errors in 75 min) |
| `backend` reported by the lab | **`tensorrt`** for every detector answer while the service ran (1 223 of 1 223 in the replay session) |
| time to the first detection | under 1 s once something moves. With nothing moving, the first answer is the room scan after **about 13 s**, because the still picture needs 25 frames at 0.5 s. |
| detector picker | present in the panel: RF-DETR 640 (default), 960, D-FINE 640 and 320. It switches live and is kept in localStorage. |

Issues:

- The first Playwright Brave launch closed by itself; the second worked. This is a tool flake, not the lab.
- The local front end calls `/nvr/api/alerts` and `/nvr/api/live-stats`, which return **404** from the
  deployed VM app. This is version skew between this checkout and the VM. The error is harmless but shows
  on every page load.

## 2. Detection: B (my visual judgement)

**Service area, 12:26:43–12:29:30.** About 8 real people passed. The receptionist is partly in view at the
bottom left.

- **Found:** every person who walked through the turnstile or stood by it. For example, a man on the phone
  was boxed in every sampled frame for 70 s. The receptionist's arm and hand was also boxed (correctly, as a
  person).
- **Missed:**
  - 1 man half hidden behind the wall at the back (12:28:55); he was only a moving area, not a person;
  - at 12:28:56, two people walking side by side got **one** box: one person missed, merged.
- **Invented:** no false people in this window.
  - One duplicate: the receptionist was both P2 and "#94 person 99 % · with cell phone".
  - Turnstile arms, shadows and chairs give unnamed orange moving areas, which is expected motion noise.

**Office Entry, 12:38:45–12:39:55.** About 10–14 people were visible, mostly seated at distant desks.

| | RF-DETR 640 | RF-DETR 960 |
|---|---|---|
| people followed at once (mean / max) | 5.4 / 9 | 4.5 / 9 |
| IDs issued in 60 s | 19 | 24 |
| worker time per detector look, p50 / p95 | 152 / 215 ms | 226 / 257 ms |
| detector answers in 60 s | 254 | 196 |

- 640 followed about half the visible people. Seated people who do not move are not followed, by design;
  the room scan lists them.
- **Invented:** the brown/orange **bean bag** became P21 (12:39:54). The same bean bag is also saved as a
  sighting picture and as a face group (see 5 and 6).
- **960 "accurate":** on this clip it found *fewer* people, gave more IDs and was about 1.5× slower. It is
  not worth it as a default. This rests on one clip, so it needs the marked set to settle.

**Look rate on a busy camera:**

- about **1.4 whole-picture/mover looks/s + 2.75 quick person looks/s**;
- at night with nothing moving: 0–2.5 looks/s, plus face looks of about 2 heads/s;
- per-look worker time (draw + read pixels + service + decode): p50 45–150 ms, p95 130–215 ms, rising with
  load.

## 3. Tracking: C

- **Single person:** the man on the phone kept **P3 for 70+ s** while moving around the turnstile, partly
  out of frame, and went stale at the edge cleanly.
- **Groups.** On Service area, 12:28:53–12:29:04:
  - **Swap:** P14 jumped from the man by the water cooler to a man in a black jacket coming through the
    turnstile. In the log, P7 moved from x 0.29 to −0.14 and then 0.36 in 2 s while P8 appeared where P7
    had been.
  - **Fragmentation:** the black-jacket man was then P14 → P21 within 3 s, and the box of P19 (checked
    shirt) drifted onto the black-jacket man's head.
  - **Ghost:** after a person left, P21's box stayed on the empty right edge for about 1 s (stale, drawn
    dimmed).
  - Over the 3-minute window: **12 IDs for about 8 people**.
- **Occlusion:** the receptionist, hidden for about 14 s by people passing, came back as a new number
  (P2 → P13).
- **Office Entry:** 19 IDs a minute for about 8–10 movers. Small, distant, seated people churn.

## 4. Motion layer and room inventory (live, night): B+

| camera | listed | my count in the picture | invented |
|---|---|---|---|
| Outside Sales Cabin (640×360 sub stream, IR) | 14 chairs, 4 tv, 4 keyboard, 2 mouse | about 20 chairs, about 8 monitors | none |
| Office Entry (1080p, IR) | 7 chairs, 1 tv (a monitor, 45 %), 1 person (77 %, a real person moving at the back) | more chairs at distant desks | none |

- **Timing:**
  - motion steps 1–4: **2.3 ms per frame** at 320×180;
  - still picture: 30 ms;
  - room scan (whole picture + 4 quarters): 0.4–0.5 s every 30 s.
- **Daytime motion layer:** turnstile arms, shadows and reflections make many unnamed moving areas (#70,
  #71, #80, #86…). They are never named as people, but they add clutter and give the face layer "moving
  areas" to search.

## 5. Faces: C-

**Replay, Service area, about 4 min, about 8 people, empty face book:**

- 1st pass: **38 faces read, 10 groups** (A–J) for about 6 readable people.
- The same man (P7) was put in **3 different groups within 3 s** (f3 → f4 → f5), and P9 was put in f9 → f10.
- 2nd pass over the same footage: the book re-recognised P21 → f5, P19 → f6 and P14 → f9, but still added
  groups. That made 15 in total, versus about 8 real people.
- **Wrong merges:** I saw none for real faces in the replay. One doubtful case: P19 was tagged "Face L"
  while its box sat on another man's head.

**Stored findings, from the 2026-12-21 daytime watch with the code of that day.** There are 47 groups, and
**33 are singletons (70 %)**. Contact sheet of the biggest groups:

| group | pictures | verdict |
|---|---|---|
| Face AA | 24, Office Entry | **not a face: the orange bean bag**, every picture |
| Face BE | 24, Service area | one woman, consistent and sharp ✔ |
| Face M | 24, both cameras | one man, consistent ✔ (possibly a correct cross-camera match) |
| Face AR | 17, Office Entry | **mixed:** a hand, a bearded man, then a phone or camera object |
| Face Z | 11 | the man with a cap, consistent ✔ |
| Face Y | 7 | dark, mostly leaves with part of a face |
| Face L | 4, both cameras | **garbage merge:** a phone in a hand, the "10:57" clock overlay, an ear, one face |

**Gate behaviour:**

- The "rather miss than merge" rules work for real faces: few wrong merges, many splits.
- **Faces not inside any followed person are still read and saved.** The sources are the "four quarters"
  wide face look and the head looks at room-scan "people". The room scan's false "person" on the bean bag
  is what feeds 24 bean-bag "faces" into the store. See bug 3.
- At night, the one guard at Main Entry produced **346 face reads in about 40 min**. That is about 2.5
  writes/s when saving is on, all into one or a few groups.

## 6. Findings store: B-

- **Totals:** 382 sightings, 162 face pictures, 47 faces and 0 named people, using 8.0 MB on disk. Video
  uses 342 MB in 21 files. Disk checks work: 80.9 GB free, 48 h / 60 GB limits shown.
- **Sharpness**, from a contact sheet of 32 evenly sampled sighting pictures across both cameras:
  - 24 are usable person pictures;
  - 3 are motion-blurred;
  - 2 are thin slivers of an arm or edge;
  - 1 is the bean bag;
  - 2 show chairs with nobody.
- **Face pictures:** sharp for the good groups (BE, M, Z).
- **Replay:** "not saving" is correct. No writes happened during replay runs.
- **Live saving works.** The Motion lab panel on Office Entry (00:35–00:36, before I blocked writes) saved
  **2 sightings with 6 pictures** of a person moving at the back at night: 54–130 px tall, sharpness 31–60,
  and the sharpest one marked as main.
- For the multi-camera test I blocked all writes. What would have been written: 386 face/sighting writes in
  about 6 min from one page (mostly the guard). The store's notes said so correctly ("The findings database
  refused a face: blocked by test").

## 7. Capacity: B

Live cameras on the **main stream (1080p H.265)**, 4 cameras per `watch.html` page, each page in its own
visible window. One lab page = one detection worker = one service connection.

| cameras | frames/s per camera | browser RAM | browser CPU (of PC) | PC CPU | free RAM | GPU busy | VRAM used |
|---|---|---|---|---|---|---|---|
| 4 | 14.5–27.5 | 2.5 GB | 15 % | 23–40 % | 5.2 GB | 5–27 % | 3.8 GB |
| 8 | 25–27.5 | 2.3–2.5 GB | 25–29 % | 60–74 % | 5.2 GB | 20–38 % | 3.8 GB |
| 12 | 21–25 (later 9–25) | 3.9–4.5 GB | 42–51 % | 70–80 % | 3.4–4.1 GB | 20–40 % | 4.3–4.5 GB |
| 16 | **12–13, some 7.5** | 4.1 GB | 39–45 % | 63–73 % | 4.0 GB | 15–37 % | 4.9 GB |
| 20 | **0–3 on the 5th page** | 5.1 GB | 45 % | 57–71 % | **2.95 GB** | 22–38 % | **5.48 of 6.1 GB** |

I stopped at 20. Two things went wrong at that level:

- The service **refused the 5th connection** ("too many connections": `NVR_AI_MAX_CONNECTIONS` = 4), so
  that page loaded WebGPU models.
- VRAM and RAM neared their limits.

**Service load with 12 night cameras:** RF-DETR 5.1 runs/s, YuNet 13.8 runs/s (face looks continue with
nobody moving) and SFace 0.1 runs/s. Service CPU was about 3 %.

**`bench_cameras_node.mjs` 36 2 20 2.** This re-checks the "36 cameras at 2 looks/s" claim.

| run | answered/s | failed | ask → answer p50 / p95 | GPU busy |
|---|---|---|---|---|
| PC idle (browser closed), run 1 | **72.0 of 72** | 0 | **17 / 35 ms** | mean 38 %, max 83 % |
| PC idle, run 2 | 72.0 | 0 | 16.7 / 30.9 ms | mean 38 % |
| PC idle, 24 × 2 | 48.0 of 48 | 0 | 18 / 28 ms | mean 32 % |
| with 12 live cameras in the browser | 71.5 of 72 | 0 | **202 / 370 ms** | mean 44 % |

- **The claim holds** for the service alone, and latency was better than the README's 35 / 78 ms. No
  memory crash this time: free RAM stayed ≥ 2.95 GB all session.
- Sharing the PC with a busy browser does not cost answers, but it costs **about 10× in latency**.
- **The real ceiling on this PC is the browser decoding 1080p H.265:**
  - about 12 cameras at full rate;
  - 16 at half rate;
  - 20 starve.
  - The service is idle by comparison at night. Day load on 12 busy cameras would be about 12 × 4 looks/s
    = 48 looks/s, inside the bench's 72.
- **Background tabs:** a background (hidden) tab drops to **1 frame/s**: Chrome throttles the 250 ms poll
  in `follow-frames.js` to 1 s. Lab pages must be visible windows, or run in the headless watch station.

## 8. Reliability: D

The run lasted **54 minutes with 12 live cameras** (00:38–01:32), plus brief 16- and 20-camera steps.

| event | result |
|---|---|
| **SSH tunnel killed** for about 2 min, then restarted | All 12 players retried their WebSockets (WebSocket errors only in the console). After the tunnel came back, **all 12 played again within 3–42 s** with no reload. While the tunnel was down, tiles kept saying "running" with stale counts. This is by design: a frozen picture is only declared after 60 s (`watch.js` STUCK_MS). |
| **AI service stopped mid-run** (`stop.ps1`), 1st time | 1 of 3 pages fell back to WebGPU (237 WebGPU answers) and later stopped too. The other 2 pages **never answered again**: a direct detect call into their worker hung for **30 min**. |
| …service started again (11 s) | The 2 wedged pages **did not recover**. Only a page reload fixed them. The page that had not hung reconnected to `tensorrt` by itself (114 ms). |
| **Repeat of the stop, 2nd time** | **All 3 pages** stopped answering within 8 s, and still did at +38 s and after the service was back. Again only a reload fixed them. |
| control: a **fresh** lab page while the service was down | WebGPU fallback works: detector loads in 2.4 s, looks take 1.35 s first, then 228–330 ms (640). |
| memory while wedged | Browser RAM grew **3.4 → 6.2 GB in 30 min (about 80 MB/min)**. After the reloads it was back at 3.1–3.4 GB. Before the stop it was flat (3.2–3.4 GB for 10 min). |
| console | Only WebSocket failures during the tunnel drop, and the two 404s (section 1). No exceptions. No passwords or tokens in any console log (checked). |
| lab server | No errors in 75 min. |

What happens to the user: if the TensorRT service stops or crashes while the lab runs, the lab silently
stops detecting on every page. Tiles still say "running", memory climbs, and nothing comes back without a
reload. See bugs 1–2.

## 9. UX of the lab panel: C+

What works:

- The numbers are honest and detailed: per-step milliseconds, the engine ("TensorRT service, WebGPU
  standing by"), why a face was not read ("too small 31 px", "turned away?").
- The layer toggles and the detector picker are clear.
- The inventory "Listed from 45 %" is explicit.

What is confusing or broken:

1. **Replay "Run the lab on this video" draws nothing.** There is only a status line ("1 person, 1 moving
   area, 7 faces read"). There is no way to see what it found on daytime footage without a harness.
2. **The panel covers the right third of the selected camera picture**, so the overlay is hidden under it.
3. **A dead lab looks alive.** After the service stops, tiles keep "running" and the panel keeps its last
   numbers (reliability above).
4. Replay timeline: picking "2 hours" or "20 minutes" with nothing playing shows 00:00–02:00, not the hours
   that have video.
5. `watch.html` opened directly (not by the station) shows camera keys (`69ad3db5:7`), not names.
6. The faces panel at night says "9 seen (9 too small)" and "5 heads analysed a second" with nothing
   moving. That is correct, but it reads like activity.
7. `score.html` works, but there is only 1 marked frame, so the scores mean nothing yet.

## Bugs found (not fixed)

1. **A detection worker request never times out.** `public/js/lab/detector.js:41-53`: `ask()` has no
   timeout. A worker that stops answering stops the lab for good, and each new look transfers more bitmaps
   into it (the memory growth).
2. **The WebGPU fallback mid-run hangs.** `public/js/lab/engine-detr.js:162-176` (`lookMany` → `gpu.run`)
   and `engine-detr.js:92` (`queue = job.catch(...)`): runs are chained, so one WebGPU run that never
   settles blocks every later look. My guess, not proven: the standby WebGPU session made at load time
   (`engine-detr.js:117-122`) does not survive the switch after an hour idle. The service client
   (`tools/lab/ai-native.js`) itself looks correct: requests time out at 3 s and fail on close.
3. **Faces outside any person are read and saved.**
   - `public/js/lab/core-faces.js:169-178` accepts and saves a face when `personId` is null.
   - Two sources feed it: `core-faces.js:72-75` (the wide "four quarters" look) and `core-faces.js:77-80`
     (head looks at room-scan "people", including false ones like the bean bag).
   - Result: a 24-picture "face" of a bean bag, and a group made of a phone, the clock overlay and an ear.
4. **Room scans do not report a backend.** `public/js/lab/detect-worker.js:122`: the scan result has no
   `backend`. The page cannot tell which engine served room scans, and turn slots (`lab-shared.js:31`) only
   learn from looks.
5. **Hidden pages poll at 1 Hz, not 4 Hz.** `public/js/lab/follow-frames.js:5,33`: the 250 ms poll is
   throttled to 1 s by the browser in background tabs.
6. **There are more lab pages than service connections.** `nvr-ai-service` `NVR_AI_MAX_CONNECTIONS` = 4,
   but each lab page is one connection. A 5th page falls back to WebGPU (and adds about 0.6 GB VRAM).
7. **Version skew:** `/nvr/api/alerts` and `/nvr/api/live-stats` return 404 from the deployed app when used
   through the lab server.
8. **A frozen picture is reported late.** `tools/lab/watch.js:10,91-101`: a frozen tile still shows
   "running" for 60 s.
9. **Replay draws no overlay.** `tools/lab/replay.js:186-209`: the runner has no drawing (see UX 1).

## Top things to fix first

1. **Survive the service going away:** a timeout on worker requests (bug 1), and a WebGPU fallback that
   cannot block the queue, or restart the worker (bug 2).
2. **Faces must belong to a followed person**, or at least not be saved without one (bug 3). Purge the
   bean-bag and mixed groups (AA, AR, L) from the findings.
3. **Tracking in groups:** swaps and fragmentation are the main gap before tracing people across cameras
   can work.
4. **Replay overlay** (bug 9). Then mark 100+ daytime frames so detection can be scored with numbers
   instead of my eyes.

## What ran and what was cleaned up

- **Started and stopped by me:**
  - the lab server (8795);
  - one SSH tunnel (8794 → 172.18.0.3:8787), killed once on purpose and restarted, then stopped;
  - the AI service (8797), stopped twice on purpose and restarted, then stopped;
  - the Brave tabs and windows;
  - a resource sampler.
- **Ports at the end:** 8794, 8795 and 8797 are free; `run/session.json` is gone.
- **Not touched:** the footage collector (`playback_collect.py`) and its tunnels, and other processes.
- **Deleted:** every screenshot, contact sheet and thumbnail copy I made (`.playwright-mcp/agent-*`, one stray
  `agent-shot-01.jpeg`), and my console and snapshot logs. Older `.png` files in `.playwright-mcp/` (73,
  from earlier sessions) were not mine and are left as they were.
- **Findings and recordings:** the only new rows are the Motion lab panel's own 2 Office Entry sightings
  (6 pictures, 00:35–00:36). They are kept on this PC, as the lab normally does. All writes were blocked
  during the multi-camera test, and replay does not save. The detector choice in the test browser profile is back
  to RF-DETR 640.
