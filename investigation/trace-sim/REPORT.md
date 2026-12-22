# Cross-camera tracing simulation: report

This is internal research, done on this PC only. The recordings are from 21 Dec 2026 (IST), from the office Hikvision recorder, and were pulled through the app's existing export API.

Pictures, video, crops, faces, contact sheets and profiles stay in `nvr-lab-testset\trace-sim\` and are not committed.

Every "right/wrong" below about a link is **my visual check** of contact sheets, not ground truth. A person still has to verify; the sheets are listed in section 11.

## 1. Short answer to "can we build a God's eye?"

| Question | Answer, with the evidence |
|---|---|
| Follow a person who walks in, camera to camera, over the next minutes? | **Yes, mostly.** Full view followed 8 of 13 checked entrants through 2-10 sightings each (lift, entrance, office entry, bays, washroom, pantry, desks); Focus followed a 9th. After the fixes I saw no wrong Full-view sighting (2 I couldn't judge). The other 4 entrants were not linked to anything. |
| Follow them all day? | **Partly.** Hours apart there is no timing cue. Body/clothes search finds the person when the clothes are distinctive (one man: 12 of 12 hits right, morning and lunch). For ordinary dark clothes, 5 of the 8 searches that passed the accept bar had the wrong top hit. **Faces at the entrance turnstile** are the best anchor across the day: matches scoring 0.5 or more were right 6 of 9 times (3 I couldn't judge, none clearly wrong). |
| Run on recordings in fast-forward? | **Yes.** 12.3x real time on average (9.8-16.2x per camera) with everything on, on this laptop GPU: 11 camera-hours in 54 minutes. |
| Find a person from one picture? | **Yes, ranked for a human to check.** A standing or walking query works (12 of 12 right across the day for one man; 5 known sightings in the top 8 for another). A seated back view does not. |
| Find an object? | **Only as a filter.** For example, "dark backpacks at Office Entry 10:00-10:10". It cannot pick out "this exact bag". |
| Restore blurry faces? | **No, not for identification.** Generative restorers invent a face (a bearded man became a white-haired woman). Classic sharpening adds a little on tiny faces. See section 7. |
| Focus vs Full view? | **Full view was more accurate.** Focus watches about 3-15x less camera time. It made 2 wrong first hops in 8 traces, because it cannot see that a candidate is someone else's better match. |

## 2. What was run

| Item | Value |
|---|---|
| Windows (IST, 25 min each) | W1 09:55-10:20 (arrival), W2 13:20-13:45 (lunch), W3 19:30-19:55 (leaving) |
| Cameras | 1 Service area (entrance turnstile, from inside), 17 Lift Area, 16 Office Entry, 18 open bay, 20 HR, 13 Conf Room Outside 13, 15 Outside Washroom, 4 Pentry, 2 Outside Sales Cabin, 8 Accounts |
| Not covered | Cam 7 (Main Entry) has no recording that day until 20:09. Accounts W3 looped (only 7 minutes of unique video, not used). |
| Video | Main stream only (ISUP gives no sub stream); 1080p (Accounts 1280x960) |
| Exports | 29 window exports plus 183 short cam-1 exports (174 chunks of 30 s every 26 s, 9 of them retried once); see 9.1. All exports were deleted from the VM, and the VM clips folder was checked empty at the end. |
| Clock alignment | Every file aligned to the burned-in OSD clock (tick phase plus digits). File offsets ran from -3.7 to +4.2 s. |
| Detection | RF-DETR Nano 640, PyTorch fp16, 5 frames/s; people, bags, laptops, phones |
| Tracking | ByteTrack-style (two-stage score, IoU 0.25, constant velocity, 2 s lost limit) |
| Body re-ID | OSNet-AIN x1_0, fp16, 256x128, up to 8 sharp crops per track |
| Clothes | Named-colour histograms of upper and lower body (the lab's method) |
| Faces | YuNet + SFace (OpenCV), searched only in the head part of person boxes taller than 140 px |
| Linking | Per-camera-pair z-scores of body and clothes similarity, plus a face term and the learned walk-time map |

Volumes:
- 5,904 tracklets (at least 1 s, with a body feature), 3,645 after merging chunk duplicates and track splits.
- 31 entrance tracklets walking in during W1, 28 of them with a usable face.
- On disk: 7.0 GB of video and 6.3 GB of scan results.

## 3. Speed (fast-forward factor) on this PC

Hardware: RTX 4050 Laptop 6 GB, one process, decode then GPU (not pipelined). Each window file is 25 minutes of 1080p video, sampled at 5 detections/s.

| Measure | Value |
|---|---|
| 26 window files, everything on | 11.0 camera-hours in 53.8 min, **12.3x** overall; per file 9.8x (busiest bay) to 16.2x (Accounts); median 12.2x |
| Office Entry, by level | detect only 15.4x, + body re-ID 14.1x, + faces 13.3x |
| Cam 18 (busiest) | 9.8x; it was 6.9x before face search was cut to once a second per track |
| Where the time goes | decode 28% (CPU), detection 54% (8.6 ms/frame), re-ID 7%, faces 7%, tracking 1% |
| Cam 1 chunks | 1.38 h in 7.9 min (10.5x) |

**Capacity:**
- Live: about 55-65 ms of GPU per camera-second at 5 fps, so this GPU follows about **12-15 cameras** in Full view.
- Recordings: one camera-hour in about 5 minutes, so a 10-camera office day (10 h) takes about 8 hours on this PC.

Not tried yet:
- pipelined decode (the decode share overlaps);
- TensorRT for RF-DETR (typically about 2x);
- 3 fps on quiet desk bays.

## 4. Tracing results

### 4.1 Entrance to the next camera (W1)

For each of 33 W1 entrance tracklets I looked at the best 3 candidates on cameras 16 and 18 a few seconds later.

| Outcome (my check) | Count |
|---|---|
| Top candidate right | about 16 |
| Top candidate wrong | 6 |
| Too dark or back view to judge | 11 |

- Right links scored 2.6-4.8; wrong top candidates scored 2.4 or less.
- The Focus rule is therefore: a score of at least 2.5, and a lead of at least 0.8 over the runner-up on the same camera.

### 4.2 Traced people (W1, from the entrance)

Two pick sets were checked: 8 seeded random picks on W1 data, then 8 on the final all-window data. Some people appear in both. Profiles are listed separately.

| Person (entrance time) | Focus | Full view |
|---|---|---|
| Woman, LAKE hoodie (10:11:51) | 1>16>18>13: right | lift, 1, 16, 18, 13: 5/5 right |
| Man, brown shirt (10:07:54) | 1>13 right, then stops | lift, 1, 16, 20, 15, 13, 2, 13, 2, 2: 10/10 right |
| Woman, SUN sweatshirt (10:00:37) | 3 hops right, then drifted to 3 other people (see 4.3) | lift, 1, 16, 20: 4/4 right |
| Man, cap and navy jacket (10:00:47) | first hop **wrong** (the blue-hood man); then 16 right, and 16 again 6 min later (face 0.65) right | 1, 8, 16, 18, 13/4: right; one Sales Cabin close-up I can't judge |
| Man, blue hood and white trousers (10:01:00) | 7 hops: 16, 18, pantry x2 right; pantry, 18, 16 at 10:16-10:17 probably right | only the entrance (his sightings went to a duplicate entrance track) |
| Man, yellow shirt and olive jacket (10:04:10) | 16, 18, his desk at Sales Cabin: 3/3 right | 1, 16, 18: right |
| Woman, light vest (10:07:54) | 20, 15: right | lift, 1, 20, 15 (profile run: 9/9 right) |
| Man, navy blazer (10:18:47) | nothing | 1, Accounts: right |
| Man, blue shirt (10:01:08) | 16 (looks right) | lift, 1: right |
| 4 others (10:05:41, 10:07:27, 10:12:03, 10:13:49) | no hop | nothing beyond the lift or entrance |

How far traces got:
- Usually 1-6 minutes after entry, until the person sits down.
- With seat memory, some reached the end of the window at a desk.
- The longest correct one ran 12 minutes: the brown-shirt man to 10:20:23.

### 4.3 What went wrong, and the fixes

- **Chaining in Full view.**
  - What happened: greedy linking joined the SUN-sweatshirt woman to three men with backpacks (12 sightings, 7 wrong).
  - Fix: merge two identities only if their average link is at least 2.0 and their two clearest views also agree (at least 1.5).
  - After the fix: 4/4 right.
- **Seat memory drifting.**
  - What happened: a later tracklet starting where the brown-shirt man sat was a white-shirt man at the same desk.
  - Fix: a smaller bonus plus a clothes veto. It still drifts on similar clothes: the SUN-sweatshirt woman's Focus trace went on to a white-top person, then a white-shirt man.
- **Focus cannot see conflicts.** It twice took the blue-hood man for someone else, because his sighting was close enough. Full view gives each sighting to its best person.
- **Junk faces.**
  - What happened: a blurred back-of-head blob passed YuNet (score 0.87) and matched a real face at 0.51.
  - Fix: faces with sharpness under 6 are ignored for matching.
  - Off the entrance, the median face is 47 px with sharpness 5; at the entrance it is 99 px with sharpness 14. Faces are an entrance cue only.
- **ID swaps inside tracks.**
  - Two people entering together share one entrance track (10:07:54: the brown-shirt man and the light-vest woman).
  - Stitched desk tracks sometimes hold two people.
  - This mixes faces and body features, and is the largest remaining error source. It is also why "impostor" face scores between simultaneous tracks look high (p99 0.87).
- **Duplicate tracks.**
  - The tracker sometimes starts two tracks on one person, and chunk overlaps repeat people.
  - These are merged by box overlap at the same moments (W1 cam 1: 74 to 56 tracklets).
  - Some duplicates survive (10:01:00 and 10:01:05 are the same man).

### 4.4 Focus vs Full view

| Mode | What it does | Result |
|---|---|---|
| Full view | Every detection on every camera, linked globally | Right more often; per checked trace, at most one sighting I couldn't judge |
| Focus | Only the map's next cameras, inside their walk windows | Watched 197-1,385 camera-seconds per trace, against 1,100-9,700 for all 10 cameras over the same span (about 3-15x less live work). Wrong first hop in 2 of 8 traces; drifted after a desk in 1. |

## 5. Through the day (W1 to W2/W3)

The windows are hours apart, so there is no walk timing.

**Body and clothes search from each traced identity** (best of its 4 clearest sightings, against each later window):
- 8 of the 16 searches cleared the 3.5 bar.
- Of those 8: top hit right 3, wrong 5.
- The right person was at rank 2 in 2 more.
- Right ones: the navy-blazer man back through the turnstile at 13:33; the yellow-shirt man at his desk at 13:30; the light-vest woman leaving at 19:36.
- Scores do not separate right from wrong at this distance in time.

**Face at the entrance** (all 28 morning entrance faces against 75 later Service-area faces):

| Best later face score | Pairs | My check |
|---|---|---|
| 0.5 or more | 9 | 6 right, 3 I couldn't judge, none clearly wrong |
| 0.363-0.5 | 16 | mostly wrong (about 10 wrong, 3 right) |

- OpenCV's 0.363 line is far too loose across hours (lighting and angle). 0.5 works.
- Right matches included the blue-hood man leaving at 19:36, the SUN-sweatshirt woman back from lunch, and the blue-shirt man at 13:42.

**Person search with distinctive clothes:** the green-hoodie man from one side/back crop at 10:12. Top 12 over all windows were all him: arrival 09:58 (lift, entrance, office entry), his desk, the pantry, and lunch time 13:29-13:33 on 4 cameras.

**Design consequence:** for all-day identity, anchor on the turnstile faces (each pass is a check-in/check-out with a clear face). Use body and clothes inside a window, where timing and the map limit the candidates.

## 6. Camera map (learned from all three windows)

How edges are learned:
- Only confident (score at least 3), mutually best links are used.
- **Walk edge:** its gaps must bunch into one band at least 3x the chance level.
- **Overlap edge:** at least 5 same-person pairs seen at once, and at least 0.6% of all pairs seen at once on those two cameras. True overlaps ran 0.7-1.5%; others 0.1-0.4%.

Clear edges (median gap, count):

| Route | Edges |
|---|---|
| Arrival | Lift > Service area 1.7 s (n=13); Service area > Office Entry 3.5 s (13); Service area > cam 18 6.4 s (7); Service area > HR 39 s (5); Service area > cam 13 14 s (5) |
| Leaving | Office Entry > Service area 4.9 s (19); Service area > Lift 0.6 s (19); Office Entry > Lift 12.4 s (14); cam 18 > Service area 9.4 s (15); cam 18 > Lift 17 s (11) |
| Inside | Sales Cabin > cam 18 2.3 s (12); HR > cam 13 3.1 s (12); cam 13 <> Pentry about 0 s (11/8); Sales Cabin > Office Entry 9.4 s (8); HR > Washroom 2.7 s (6) |
| Overlapping views | Office Entry-cam 18 (n=80); cam 13-Washroom (28); cam 13-Pentry (20); Lift-Service area (7, through the glass at the turnstile) |

- Cam 2-cam 13 overlap was confirmed by eye (the brown-shirt man at his desk on both) but fell under the share bar with all windows. Treat the thresholds as a starting point.
- Edges seen 3-4 times are in the JSON but not drawn.
- Files: `investigation/trace-sim/camera-map.json` (text) and `nvr-lab-testset/trace-sim/map/camera-map.png/.svg` (picture, local).

**Overlap handoff:**
- Cameras learned as overlapping may hold one person at the same time. Full view merges them, and Focus adds the "overlap twin".
- The clearer view is the sighting with the largest body, sharpest crop and best face (`link.clarity`). That picks the 18/16 view over the other in the checked traces.

## 7. Restoration test

**Setup:**
- 40 entrance people.
- Reference: their best face.
- Probe: their second face, either as recorded or degraded (blur, shrunk to 28 px, JPEG quality 40).
- Matching: SFace cosine. "Over 0.363" means OpenCV's same-person line.

| Probe | Method | Genuine mean | Genuine over 0.363 | Impostor over 0.363 | Rank-1 | ms/face |
|---|---|---|---|---|---|---|
| degraded | none | 0.276 | 27.5% | 1.2% | 50% | 0 |
| degraded | classic denoise+sharpen | 0.320 | 42.5% | 2.2% | 47.5% | 44 |
| degraded | Real-ESRGAN x4 | 0.318 | 40.0% | 2.3% | 37.5% | 72 |
| degraded | GFPGAN 1.4 | 0.096 | 0% | 0.1% | 7.5% | 138 |
| degraded | CodeFormer | 0.237 | 17.5% | 0.3% | 30% | 245 |
| as recorded | none | 0.593 | 77.5% | 2.9% | 80% | 0 |
| as recorded | classic | 0.560 | 80.0% | 2.6% | 75% | 43 |
| as recorded | Real-ESRGAN x4 | 0.580 | 75.0% | 2.8% | 80% | 118 |
| as recorded | GFPGAN 1.4 | 0.372 | 47.5% | 1.3% | 57.5% | 125 |
| as recorded | CodeFormer | 0.397 | 55.0% | 1.7% | 70% | 240 |

**Verdict: no method improves identification.**
- **Classic sharpening** raises genuine scores on tiny faces, but impostor scores rise too and rank-1 does not improve.
- **Real-ESRGAN** pulls impostors up the most (p99 0.366 to 0.416 on degraded faces).
- **GFPGAN and CodeFormer replace the face.** On a degraded bearded man, GFPGAN drew a smiling white-haired woman; CodeFormer adds lips and skin texture that were never there. Their input here was the tight 112 px SFace crop, not the FFHQ alignment they expect, which makes them worse; the lesson still holds.
- **Multi-frame fusion** (mean after translation alignment) came out blurrier than the best single frame whenever the pose changed. The profile page shows it only when it is sharper.

**Rule kept:** generative output is stamped "AI-enhanced (guessed detail)", shown only, and never matched.

"Video reconstruction" can recover only what several frames really contain: fusion with proper alignment, deblurring and denoising. It cannot recover a face that was never resolved. Real gains would come from the cameras: sub stream for detection plus main-stream crops, a higher bitrate, and better lighting at the entrance.

## 8. Search

**Person from one crop** (OSNet + clothes + face when present):

| Scope | Load | Query features | Ranking |
|---|---|---|---|
| W1 (794 tracklets) | 2.3 s | 1.3 s (model load included) | 4 ms |
| All windows (3,645 tracklets) | 16.6 s | 2.5 s | 16 ms |

Results (section 5 covers the all-window green-hoodie run):
- Green-hoodie man: 7 of 7 right in W1.
- Brown-shirt man from cam 16: his 5 known sightings at ranks 1, 2, 3, 5 and 8.
- Seated man seen from behind: one plausible hit, the rest wrong.

**Object** (COCO class + colour histogram of the object crop):
- 1,422 kept object crops in W1: 749 backpacks, 345 laptops, 188 handbags, 102 phones, 38 suitcases.
- Index 0.1 s, query 1 ms.
- A grey-backpack query returned the same bag 3 times (same carrier), then other dark backpacks.
- An object needs its own re-ID embedding before "this bag" can work. Class plus colour plus carrier is a filter.

## 9. Problems met

### 9.1 Service-area exports loop

- Long ISUP exports of cam 1 loop: the playback restarts every 40-65 s. A 25-min file held 09:54:59-09:56:04 over and over (318 s of media for 1,592 s of wall time).
- Fixed with 30 s chunks every 26 s, plus loop detection (media shorter than 0.6x wall time).
- 9 chunks failed ("No video arrived") or looped; they succeeded on one retry.
- Accounts W3 also looped (422 s of media).

### 9.2 Clocks

- File starts are 1-4 s off the asked time, and camera clocks differ by a few seconds. Every file was aligned from its burned-in clock.
- The OSD box had to be set per camera.
- At midday the clock turns black over bright backgrounds, which broke automatic digit reading. The reader now accepts inverted digits; 13 full files were read by eye.

### 9.3 Memory

- The scan results are 6.3 GB.
- The analysis keeps only 3 small body pictures per tracklet. During the 2- and 3-window runs, free RAM stayed at 5.9 GB or more (the stop line was 2 GB).

## 10. Recommended designs

- **Full view for recordings and as the source of truth.** Detect, track and re-ID everything. Link globally, with:
  - per-camera-pair normalisation;
  - the anti-chaining rules (average link, clearest views agree);
  - conflicts (one person cannot be on two non-overlapping cameras at once);
  - mutual-best pairs.
- **Focus for live following.**
  - Seed it from a Full-view identity.
  - Use the map's walk windows (at least 30 s) and the 0.8-lead rule.
  - Escalate to Full-view resolution for the few seconds around a hop when two people compete for one sighting.
  - Stop at a desk ("parked at Sales Cabin since 10:04") instead of guessing.
- **Entrance gallery as identity anchor.** Faces at the turnstile, 0.5 SFace for the same person across hours, a human confirming new people. Body and clothes within a window only.
- **Camera map.**
  - Learn it continuously from confident links.
  - Use a chance test for walks and a share test for overlaps.
  - Show weak edges as "unconfirmed".
- **Overlap handoff.** Merge sightings on overlapping cameras and show the clearest one (size, sharpness, face).
- **Search.** Query embedding in about 1-2 s and ranking in milliseconds per window. Results are a ranked list for a person to confirm; absolute scores are not trustworthy across hours.
- **Fixes with the most value next:**
  - a better tracker for groups (ID swaps);
  - pipelined decode and TensorRT;
  - an object re-ID embedding;
  - a re-ID model trained on data we may use (see 12).

## 11. Where the evidence is (local only, not committed)

All under `nvr-lab-testset\trace-sim\`:
- `sheets\trace-P*-focus.jpg`, `trace-P*-full.jpg`, `trace-P*-later-w1/w2.jpg`: the final 8 picks.
- `sheets\check-entry-next-w0.jpg`: entrance to next camera.
- `sheets\check-entrance-day.jpg`: turnstile faces across the day.
- `sheets\check-profile-*.jpg`, `sheets\search-*.jpg`.
- `profiles\P-100047`, `P-100754`, `P-101151\index.html`: profile pages.
- `map\camera-map.png/.svg`.
- `restore\`: before/after, generative outputs stamped.
- Numbers: `state\analysis.json`, `restore-test.json`, `entrance-day.json`, `search-*.json`, `scan-summary.jsonl`, `align.json`, `visual-check-w1.json`.

## 12. Models, licences and training data

| Model | Use | Code licence | Weights / training data |
|---|---|---|---|
| RF-DETR Nano (Roboflow) | detection | Apache-2.0 | COCO 2017 (annotations CC BY 4.0, Flickr images); DINOv2 backbone (Apache-2.0) |
| OSNet-AIN x1_0 (torchreid @ f8cd150) | body re-ID | MIT | MSMT17 (combineall): **research-only dataset** |
| YuNet 2023mar (OpenCV zoo) | face detection | MIT | WIDER FACE |
| SFace 2021dec (OpenCV zoo) | face embedding | Apache-2.0 | MS1M-derived (dataset withdrawn by Microsoft) |
| Real-ESRGAN x4plus | upscaling (test only) | BSD-3 | DIV2K, Flickr2K, OST with synthetic degradations |
| GFPGAN 1.4 | face restoration (test only) | Apache-2.0 (+ third-party parts) | FFHQ (CC BY-NC-SA 4.0) |
| CodeFormer | face restoration (test only) | S-Lab License 1.0, **non-commercial** | FFHQ |
| spandrel 0.4.2 / spandrel-extra-arches 0.2.0 | loading restorers | MIT | n/a |

For a product:
- the OSNet weights would need retraining on data we may use;
- the face models' training data needs a licence review;
- the generative restorers should be dropped.

**Deviation from the brief:** scripts that load third-party weights ran without `python -I`. With `-I`, the script's own folder is not importable. The weights stay in their own folder, which is never the working directory or on the import path; they are loaded with `torch.load(weights_only=True)` or spandrel's safe loader; and the OSNet source was read before use.
