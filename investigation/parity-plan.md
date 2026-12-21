# NVR Viewer: feature parity with the vendors' pro apps (both recorders)

Date: 21 Dec 2026. Planning only: no app code was written and no recorder, camera or test8 was contacted.

| Recorder | Model | Link | State today |
|---|---|---|---|
| **HK** | Hikvision DS-7632NI-K2 (J13218363) | ISUP 5.0 → `isup-gateway/` on test8. ISAPI is passed through `NET_ECMS_ISAPIPassThrough` | Live, sound (cams 25–27), digital zoom and snapshot work on test8. Recordings are built but not deployed. PTZ and writes are untested |
| **CP** | CP Plus CP-UNR-4K2041-V4 (Dahua) | SDK protocol on 25001 (preamble + TLS, f6 JSON-RPC, f4 text), direct or Auto Connect | Live works on the LAN (P1, behind `NVR_APP_CPPLUS_VIDEO`). Auto Connect video is proven (E-V5) and the app build (P2) is in progress. **Auto Connect currently points at this PC, so test8 has no CP Plus** |

**Rules this plan follows**

- **HK:** ISUP and ISAPI are the vendor's documented client APIs, so no observation step is needed. Every write still needs the user's OK for that change.
- **CP:** send only command sequences observed from a real client. Observation sources:
  - **(a)** KVMS Pro Lite through `mitm/relay.mjs`. The user clicks in KVMS for a few minutes.
  - **(b)** Dahua NetSDK driven by `ev4/sdk_platform.py` against `ev4/fake_recorder.mjs`. This makes zero contact with the recorder and shows the Auto Connect variant.
  - **(c)** The web UI's RPC2 traffic at https://192.168.1.5, LAN only.
  - In the end the SDK channel must carry each command, because test8 has only that link. So (c) shows the method and its parameters, and (a) or (b) confirms the SDK form before we rely on it.

---

## 1. What the pro apps offer

Sources: iVMS-4200 client manual v3.8 (live/playback toolbars, preset/patrol/pattern, two-way audio, download by file/date/tag); Hik-Connect mobile spec v3.10 and datasheet v6.7 (drag timeline, playback speed, event playback, two-way audio, motion push); Dahua DMSS (App Store and Dahua site: event playback by category, 1/8×–8× speed, export video, two-way talk, PTZ, alarm push with chosen types, remote config of camera/network/PTZ/storage); SmartPSS manual v2.0; KVMS Pro tutorial index (storage config, auto tour, event notification, playback, download/save footage, local file playback).

| Group | Features common to the pro apps |
|---|---|
| **Live** | Layouts (1–64) and saved views · main/sub switch · fullscreen · digital zoom · PTZ (pan/tilt/zoom/focus/iris, presets, patrols/tours, 3D positioning) · listen to audio · two-way talk · snapshot · manual record to a local clip |
| **Playback** | Day timeline per camera · search by type (continuous / motion / alarm / smart) · play from a time · pause, speed 1/8×–8×, frame step · download/export a clip (by time or file) · synchronous multi-camera playback (4) · digital zoom in playback · thumbnails or event list |
| **Events** | Push notifications (motion, video loss, tamper, HDD full/error, smart events) · event list or history · alarm in/out state |
| **Settings** (remote config) | Image (brightness/contrast/day-night) · OSD · encoding (resolution, bitrate, fps, codec, audio) · recording schedule and mode · motion and smart detection with linkage · HDD status/format · users · network · device info, name, time/NTP · reboot · IP channel management |
| **Health** | HDD state · channel online/offline · recording on/off per channel · device online · CPU/temperature (DMSS/SmartPSS) |

---

## 2. Matrix: feature × recorder

**Status:** ✅ done (works on the real device) · 🟡 built, not verified on the real device · 🔶 partial · ❌ missing · ⛔ cannot be used on this device.
**R/W** = what the step sends to the recorder. Every W needs the user's per-change approval. **None** = no recorder contact (client or server only).
**CP source:** **OBS** = observed from a real client (where) · **PROVEN** = our own read already ran on the SDK link without incident · **UNOBS** = not observed, so it must not be sent until observed.

### 2.1 Live

| Feature | HK status · evidence | HK source | CP status · evidence | CP source | R/W |
|---|---|---|---|---|---|
| Layouts, pages, saved views, fullscreen | ✅ `public/js/grid.js`, `wall-state.js`, `wall-mode.js`, `src/views.js` | – | ✅ same UI (needs CP video) | – | None |
| Live video | ✅ gateway `/live/<id>/<101\|102>` | ISUP `StartGetRealStreamV11` | 🔶 LAN ✅ (P1, flag); Auto Connect P2 in progress (`src/cpplus/media.js`, `autoconnect.js`) | OBS (a) KVMS, (b) E-V4, real E-V5 | R |
| Main/sub switch | ✅ `wall.quality` main/sub; enlarge = main | stream 101/102 | 🔶 `Monitor.General stream:0/1` (P1) | OBS (a) | R |
| Digital zoom on live | ✅ `tile-tools.js attachPictureZoom` | – | ✅ same | – | None |
| Digital zoom in playback | ❌ `public/js/recordings/player.js` has none | – | ❌ | – | None |
| PTZ move/zoom | 🟡 `src/drivers/ptz.js hikvisionPtz` (tested on fakes only). ⛔ on this NVR: every channel reports `PTZCtrlProxy enabled=false` or 404 | `/ISAPI/ContentMgmt/PTZCtrlProxy/channels/<n>/continuous`, `/capabilities` | 🟡 **`cpplusPtz` sends `ptz.getCurrentProtocolCaps`, `ptz.start` and `ptz.stop`, which were never observed. This breaks the CP rule; gate it off** | UNOBS → (a) KVMS PTZ panel / (c) web UI live page, only if a PTZ camera exists | R (caps) / W (move) |
| PTZ presets, patrols, 3D zoom | ❌ | `…/PTZCtrlProxy/channels/<n>/presets[/<id>/goto]`, `/patrols/<id>/start`, `/position3D` | ❌ | UNOBS → (a) | W |
| Listen (sound) | ✅ cams 25–27 via `src/isup/sound-relay.js` | ISUP PS + IMKH header | 🟡 CPAV `0xf0` audio frames are known (`src/cpplus/cpav.js`) and `Encode.AudioEnable` is read; nothing has been played yet | No new command (same `Monitor.General`) | R |
| Two-way talk | 🔶 gateway built 2026-12-21, off by default, not deployed, never sent audio: WS `:8082/talk/<id>/<ch>` (G.711), read-only `/talk/<id>/channels` from `/ISAPI/System/TwoWayAudio/channels` (`isup-gateway/src/talk*.cpp`); first real test needs approval; nvr-viewer not wired | Gateway: `NET_ECMS_StartVoiceWithStmServer` + `NET_ESTREAM_StartListenVoiceTalk` (in `HCISUPCMS.h`/`HCISUPStream.h`, unused) | ❌ | UNOBS → (a) KVMS talk button (direct); (b) NetSDK `CLIENT_StartTalkEx` against the fake recorder (Auto Connect) | W (audio out) |
| Snapshot | ✅ gateway `/snapshot` (keyframe → JPEG); `grid.js downloadSnapshot` | sub-stream keyframe (ISAPI `/picture` drops the session) | 🔶 LAN ✅ `keyframe-jpeg.js`; Auto Connect after P2 | No new command | R |
| Manual record / clip of live | ❌ | – (go2rtc RTSP 127.0.0.1:8554 → ffmpeg `-c copy` → MP4) | ❌ | – | None |

### 2.2 Playback

| Feature | HK status · evidence | HK source | CP status · evidence | CP source | R/W |
|---|---|---|---|---|---|
| Day timeline and search | 🟡 `src/isapi/record-search.js`, `drivers/hikvision-recordings.js`, `public/js/recordings/{index,timeline,overview}.js` | `POST /ISAPI/ContentMgmt/search` (passthrough) | ❌ `nvr-service.js:276` returns `{search:false}` | UNOBS (likely `mediaFileFind.*`) → (c) web UI playback search, then (a) KVMS search | R |
| Filter by type | 🔶 continuous/motion/alarm/event/manual from metadata (`RECORD_TYPES`); smart types (line/intrusion) not mapped | search `metadataDescriptor` | ❌ | UNOBS → (c) "smart search" filters, (a) | R |
| Play from a time; seek | 🟡 gateway `src/playback.cpp` (`StartPlayBack` by time → TCP 7662), `/playback/<id>/<ch>`; seek starts a new session; `nvr-service.js playbackSource`. **Not deployed** | ISUP `NET_ECMS_StartPlayBack` (mode 1 = by time) | ❌ | UNOBS → (a) KVMS play (direct sub-connection); (b) NetSDK `CLIENT_PlayBackByTimeEx` against the fake recorder to confirm it uses the same `RegSubLink` dial-back as live | R |
| Pause / resume | 🟡 player pause; the gateway pauses the upload (`PlayBackOperate`) | `PLAYBACK_OPERATE_PAUSE/RESTART` | ❌ | UNOBS → (a) | R |
| Speed 1/8×–8×, frame step | ❌. ISUP 5.0 has **no speed control** (`HCISUPCMS.h` has only PAUSE/RESTART). Do it in the browser on an exported clip, or with server-side `setpts` (CPU cost) | – | ❌ | UNOBS → (a) KVMS speed and step buttons | R |
| Download / export clip | ❌. Same playback upload → server `ffmpeg -c copy` → MP4 download; no new recorder command | `StartPlayBack` (by time, or by file name, mode 0) | ❌ | UNOBS → (a) KVMS download (probably playback at full speed) | R |
| Multi-camera synchronous playback | ❌. Gateway allows several sessions; UI missing | N sessions | ❌; keep within the stream cap (2) | after play | R |
| Thumbnails on the timeline | ❌ (decode playback keyframes; costly; low priority) | – | ❌ | – | R |

### 2.3 Events and alarms

| Feature | HK status · evidence | HK source | CP status · evidence | CP source | R/W |
|---|---|---|---|---|---|
| Live event push (motion, video loss, HDD) | 🔶 gateway built 2026-12-21, off by default, not deployed: alarm server :7663, `/events?since=` + `/events/stream` (`isup-gateway/src/alarm.cpp`, `events*.cpp`); needs "notify center" write per trigger; nvr-viewer not wired | ISUP alarm server: `NET_EALARM_StartListen` (`sdk/lib/libHCISUPAlarm.so`, unused) plus the alarm address in the ISUP registration reply. The NVR needs "Notify surveillance center" per event: read `/ISAPI/Event/triggers` (R); enabling it is W | ❌ | **Partly OBS (a):** `LogicDeviceManager.attachCameraState {channel:[-1]}` and `snapManager.attachFileProc {Events:["All"]}`. The event attach itself is hidden inside `system.attachSec`/`system.multiSec` (RPAC-128 encrypted) and the `client.notifySec` replies → (c) web UI `eventManager.attach`, or the relay with key substitution (§4) | R (subscribe) |
| Event list / history | ❌ | `POST /ISAPI/ContentMgmt/logSearch`; event-typed record search | ❌ in the app; **PROVEN read:** `log.startFind`, `log.doSeekFind`, `log.stopFind` (`ev5/logread.mjs`) | PROVEN | R |
| Browser notifications | ❌ (Notification API / Web Push) | – | ❌ | – | None |

### 2.4 Settings (remote config)

| Feature | HK status · evidence | HK source | CP status · evidence | CP source | R/W |
|---|---|---|---|---|---|
| Device info | ✅ `drivers/hikvision.js` | `GET /ISAPI/System/deviceInfo` | ✅ `drivers/cpplus.js` | PROVEN `magicBox.getSerialNo`, `getDeviceType`, `getSoftwareVersion`, `getMachineName` | R |
| Device name | 🟡 write untested (`hikvision-config.js`) | `PUT /ISAPI/System/deviceInfo` | 🟡 built: `setConfig General.MachineName`. The table shape was never observed | `configManager.setConfig` is PROVEN on this link (DVRIP, `ac_setconfig.mjs`); each table → (c) | W |
| Time / NTP | 🔶 read ✅, write 🟡 | `/ISAPI/System/time`, `/ntpServers/1` | 🔶 read ✅ (`getConfig NTP`), write 🟡 table not observed | (c) | R/W |
| Channel rename | 🟡 | `PUT /ISAPI/ContentMgmt/InputProxy/channels/<n>` (`name`) | 🟡 `setConfig ChannelTitle` | (c) | W |
| IP camera assignment, LAN search | 🟡 `hikvision-cameras.js` | `/ISAPI/ContentMgmt/InputProxy/channels[/<n>]` | 🟡 `cpplus-cameras.js`, `cpplus-discovery.js` (`deviceDiscovery.*`) | (c) for writes | R/W |
| Image (colour, day/night) | ❌ | `/ISAPI/Image/channels/<n>` (proxied to the IP cam on most NVR firmware; confirm with a GET) | ❌ | UNOBS → (c) Camera › Image (`VideoColor`, `VideoInOptions`?) | R/W |
| OSD | ❌ | `/ISAPI/System/Video/inputs/channels/<n>/overlays` (confirm for proxied channels) | ❌ | (c) Overlay page | R/W |
| Encoding | 🔶 read (stream list, codec); edit ❌ | `/ISAPI/ContentMgmt/StreamingProxy/channels/<id>` | 🔶 `getConfig Encode` read; edit ❌ | PROVEN read; write → (c) | R/W |
| Recording schedule / mode | ❌ | `/ISAPI/ContentMgmt/record/tracks/<n>01` | ❌ | (c) Storage › Schedule (`Record`, `RecordMode`?) | R/W |
| Motion detection + linkage | ❌ | `/ISAPI/System/Video/inputs/channels/<n>/motionDetection`, `/ISAPI/Event/triggers/VMD-<n>` | ❌ | (c) Event › Video detection (`MotionDetect`?) | R/W |
| Smart detection | ❌ | `/ISAPI/Smart/LineDetection/<n>`, `/FieldDetection/<n>` (depends on the camera) | ❌ | OBS (a): `VideoInAnalyse.getEnableChannels`; rules → (c) | R/W |
| HDD status | 🟡 code ✅ (`getOverview`, `inspector.js diskCard`); not confirmed over ISUP | `GET /ISAPI/ContentMgmt/Storage` | ❌ `getOverview` returns `disks:null` | UNOBS → (c) Storage › HDD | R |
| HDD format | ❌ (destructive: do not build without the user's request) | `PUT /ISAPI/ContentMgmt/Storage/hdd/<id>/format` | ❌ | (c) | W!! |
| Users | ❌ (offer read-only) | `GET /ISAPI/Security/users` | ❌ | (c) | R |
| Network | ❌ (read-only; never write over ISUP, since a wrong value cuts the only link) | `GET /ISAPI/System/Network/interfaces`, `/ISAPI/System/Network/Ehome` | ❌ (read-only) | (c); DVRIP RegisterServer is PROVEN but out of scope | R |
| Reboot | ❌ | `PUT /ISAPI/System/reboot` | ❌. `magicBox.reboot` appears in listMethod but was never observed; observing it means rebooting | (c), only with explicit approval | W!! |

### 2.5 Device health

| Feature | HK status · evidence | HK source | CP status · evidence | CP source | R/W |
|---|---|---|---|---|---|
| Recorder online, health page | ✅ `src/health.js`, `public/js/diag-health.js` | gateway `/devices` | ✅ | session keepalive | R |
| Channel online/offline | ✅ | `/ISAPI/ContentMgmt/InputProxy/channels/status` | ✅ poll `getCameraState`; push ❌ | PROVEN; push: OBS (a) `attachCameraState` | R |
| Recording on/off, per-channel HDD state | ❌ | `GET /ISAPI/System/workingstatus` | ❌ | (c) | R |
| CPU / temperature | ❌ | `GET /ISAPI/System/status` | ❌ (the CP logged 80 °C twice today) | PROVEN `log.*`; `magicBox.getCPUUsage` is listed, never observed → (c) | R |

**Totals (≈45 rows):**
- HK: 9 done, 13 built-unverified or partial, 23 missing.
- CP: 6 done, 12 built or partial (writes unobserved), 27 missing.
- The biggest CP blocker is that almost every non-live feature still has to be observed.

---

## 3. Phased plan (smallest risk first; the user's priorities are recordings, settings and zoom)

**Flags:** 👤 user at the PC (capture, ~minutes) · 🚀 deploy to test8 (approval) · ✍️ real-recorder write (approval per change) · 🔌 real-recorder reads only (CP logins are approved for testing).
Effort is in sessions, the same unit as video-plan.md: 1 session ≈ one working block.

### Phase 0: no recorder contact (can start now)

| # | Step | Flags | Effort |
|---|---|---|---|
| 0.1 | Gate `cpplusPtz` and the CP settings writes (General, NTP, ChannelTitle, RemoteChannel) behind an "observed" switch that is off until §0.6/§2 confirm them. This brings the app in line with the rule | – | 0.2 |
| 0.2 | **Digital zoom in playback**: reuse `attachPictureZoom` in `recordings/player.js` | – | 0.25 |
| 0.3 | **Manual clip from live**: server ffmpeg `-c copy` from go2rtc loopback RTSP → MP4 (limits on length and count); tile button "Record" | – | 1 |
| 0.4 | **HK export clip**: new route that remuxes the gateway `/playback` stream to MP4 for download, with a fake gateway in tests. Also speed playback of exported clips via `<video>.playbackRate` | – | 1 |
| 0.5 | **HK settings and health reads** (R only): parsers and UI for record tracks, motion, image, OSD, encoding, users, network, workingstatus, logSearch. Fixture XML comes from Hikvision's public ISAPI docs. Show as a read-only "Camera settings" panel | – | 1.5 |
| 0.6 | **CP observation tooling without the recorder:** (i) add a key-substitution mode to the relay, so that `system.multiSec`, `attachSec` and `notifySec` (RPAC-128) can be read: swap the public key in `Security.getEncryptInfo` and re-seal toward the recorder unchanged; self-test with `mitm/rrselftest.mjs`. (ii) NetSDK scripts against the fake recorder for `CLIENT_PlayBackByTimeEx`, `CLIENT_DownloadByTimeEx`, `CLIENT_FindFileEx` and `CLIENT_StartTalkEx` in auto-register mode (ev4 approach), to record the platform-side sequence | – | 1–1.5 |

### Phase 1: recordings (top priority)

| # | Step | Flags | Effort |
|---|---|---|---|
| 1.1 | **HK: deploy recordings** (gateway with playback listener 7662 + nvr-viewer). Verify search, play, seek and pause on 2–3 cameras; check the data-type log line. Rollback images `:prev` | 🚀 (NVR: reads only) | 0.5 |
| 1.2 | **CP: observe playback in KVMS** through the relay (direct, LAN): pick a day → search → play → pause → 2×/4× → step → download a 1-minute clip → close. Repeat once with the smart/motion filter | 👤 ~20 min | 0.5 analysis |
| 1.3 | **CP: observe the web UI playback search** (c), read-only page: the `mediaFileFind.*` request and reply shapes | 🔌 (LAN; never click Save) | 0.25 |
| 1.4 | **CP: build search + playback in direct mode** from 1.2/1.3 (one sub-connection, within the stream cap); one real LAN test | 🔌 | 1.5 |
| 1.5 | **CP: Auto Connect playback**: replace the sub-connection with `RegSubLink` (as in P2) once 0.6(ii) shows the SDK does the same for playback; one real test on this PC's Auto Connect listener | 🔌 (needs P2 merged) | 0.5–1 |
| 1.6 | Export clip, speed and multi-camera sync (2–4 cameras) for both brands | HK 🚀, CP 🔌 | 1 |
| 1.7 | CP on test8: restore Auto Connect to `test8.logimeter.com:7000` (recorder write) and deploy | ✍️ + 🚀 | 0.5 |

### Phase 2: settings

| # | Step | Flags | Effort |
|---|---|---|---|
| 2.1 | Deploy the HK read-only settings and health panel (0.5) | 🚀 | 0.25 |
| 2.2 | **CP: observe the web UI config pages** (c), opening only: Storage/HDD, Record schedule, Video detection, Image, Overlay, Encode, Users, Network, System info. The UI loads them with `configManager.getConfig` and similar calls | 🔌 (LAN, read-only) | 0.5 |
| 2.3 | **CP: confirm the same reads on the SDK link**: KVMS "Device Config" pages through the relay (a) | 👤 ~10 min | 0.25 |
| 2.4 | CP read-only settings and health panel (HDD, schedule, motion, image, encoding, users, network, log) | 🔌 | 1.5 |
| 2.5 | **Writes, one setting at a time:** device name → NTP → channel rename → record schedule → motion → encoding → image/OSD. Each one: backup + read-back + undo script, like `ac_setconfig.mjs`. For CP, the exact table must first be seen being saved in the web UI or KVMS | ✍️ each, 👤 for CP save capture | 0.5 per group |

### Phase 3: zoom and PTZ

| # | Step | Flags | Effort |
|---|---|---|---|
| 3.1 | Digital zoom is done on live; playback zoom is step 0.2 | – | – |
| 3.2 | Ask the user whether any camera on either recorder has a motor or optical zoom. On HK, no channel reports PTZ today (⛔ until such a camera exists) | 👤 question | – |
| 3.3 | If one exists: HK caps read then one approved move; presets/patrols/3D zoom (`…/presets`, `/patrols`, `/position3D`). CP: observe the KVMS PTZ panel (a), then build | ✍️, 👤 | 1–1.5 |

### Phase 4: events

| # | Step | Flags | Effort |
|---|---|---|---|
| 4.1 | HK: event list from `logSearch` + typed search (read) | 🚀 | 0.5 |
| 4.2 | HK: ISUP alarm listener in the gateway (`NET_EALARM_*`, alarm address in the registration reply); read `/ISAPI/Event/triggers`. Turning on "notify surveillance center" is a write | 🚀, ✍️ | 1.5 |
| 4.3 | CP: event list from `log.*` (PROVEN) | 🔌 | 0.5 |
| 4.4 | CP: live events: observe the decrypted `attachSec`/`notifySec` with the 0.6(i) relay while KVMS runs and someone walks past a camera; or use (c) `eventManager.attach` | 👤 ~10 min | 1 |
| 4.5 | Browser notifications for both | – | 0.5 |

### Phase 5: two-way talk (last; it sends audio to the site)

| # | Step | Flags | Effort |
|---|---|---|---|
| 5.1 | HK: read `/ISAPI/System/TwoWayAudio/channels`; gateway voice talk (`StartVoiceWithStmServer`), browser mic → G.711 | 🚀, ✍️ first test, 👤 (mic) | 2 |
| 5.2 | CP: observe the KVMS talk button (a) + NetSDK talk against the fake recorder (b); build | 👤, ✍️ first test | 2 |

**Total:** about 22–26 sessions. Recordings for both (Phase 0.2–0.4 + 1) is about 8 sessions; settings is about 6.

---

## 4. What can start now, without the user

1. **0.1**: gate unobserved CP PTZ and settings writes. Small, and it closes a rule violation that already exists in the code.
2. **0.2 playback zoom**, **0.3 live clip recording** and **0.4 HK export**: no recorder contact; testable with fakes.
3. **0.5 HK read-only settings and health parsers + UI**, built against fixture XML. They go live only at the next approved deploy.
4. **0.6 CP observation tooling**: the relay key-substitution mode (self-test only) and the NetSDK-versus-fake-recorder runs for playback, download, file find and talk. These make zero contact with the recorder, like E-V4.
5. **1.3 / 2.2 (optional, if the stored test login may be used):** browse the CP web UI's read-only pages on the LAN and record RPC2 traffic.
   - Logins are approved, but never click Save, Apply, Reboot or Format, and never open the web live page (the stream cap and the temperature log).
   - Send one page at a time, with no other recorder traffic at the same moment.
   - If in doubt, wait for the user.

**Needs the user (batch these into one sitting of about 45 minutes):**
- 1.2: KVMS playback and download capture.
- 2.3: KVMS config pages.
- 4.4: KVMS events.
- 3.2: which cameras have PTZ.
- Approval for the 1.1 HK recordings deploy.

**Coordination:** P2 (another agent, `src/cpplus/*`) must land before 1.5. Steps 0.1 and 1.4 also touch `src/cpplus/` and `drivers/cpplus.js`, so start them only after P2 merges, or touch only `drivers/ptz.js` and the settings gate.
