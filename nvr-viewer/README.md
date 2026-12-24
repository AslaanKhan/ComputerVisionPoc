# NVR Viewer

A self-hosted web app that connects to CCTV recorders (NVRs) directly and shows their cameras in
the browser, without the manufacturer's software or cloud. It works with recorders on the same
network and with recorders at other sites, including sites with no public IP.

| Recorder | On the same network / VPN | At another site (recorder dials our server) |
| --- | --- | --- |
| Hikvision, Prama, HiLook | ISAPI over HTTP, video over RTSP | **ISUP 5.0** through the [ISUP gateway](../isup-gateway/README.md): control, pictures and live video |
| CP Plus, Dahua, Amcrest | CGI over HTTP, or the CP Plus private protocol (port 25001); video over RTSP | **CP Plus Auto Connect** on port 7000: control and status; video only where RTSP is reachable |

What the wall does:

- **Layout** menu: 1, 2 × 2, 3 × 3, 4 × 4, or one big camera with 2, 3, 5 or 7 small ones.
  **Customise layout…** draws your own: drag tiles to move them, pull a corner to resize, add or
  remove tiles (up to 25). Drawn layouts are listed in the menu and kept with saved views.
  Every view pages when it has more cameras than tiles (arrows in the toolbar, or the arrow keys).
- **Full screen** (or **F**) shows only the video and fills the screen; **Esc** leaves it.
- Views: "All cameras", a hand-made arrangement, and named saved views.
- **Tours** (View menu): show saved views and recorders' cameras one after another, every 10 s to
  2 min. A tour waits while someone moves the mouse over the wall or uses it, carries on a minute
  after the last click, and leaves out cameras that are offline. Only the cameras on screen play.
  Each tour has a link that opens it full screen, for a screen on the wall. Tours are kept on the
  server (`data/tours.json`, `GET`/`PUT /api/tours`).
- **Pop out** a camera (the window button on its tile) or the whole view (View menu) into its own
  window, for a second screen. The camera's tile on the main wall waits, without video, until the
  window is closed or **Bring back** is pressed. **Remember these windows** keeps where each window
  sits, so they open there again later.
- **Replay** on a live tile plays the last 30 or 60 seconds over the tile; **Back to live** returns.
  Each tile keeps the last minute of the video it already receives (at most 24 MB a tile, 96 MB for
  the page); when it has less, the recorder's own recording of those seconds is played instead.
- Standard (sub-stream) or High (main stream) quality. High plays the main stream on a single
  camera, on grids of up to 4 tiles and on the big tile of a "one big + small" layout; smaller tiles
  stay on the sub stream, which starts sooner and needs far less upload. Double-click a tile, or
  press **Enlarge**, for one camera in high quality; the other tiles stop streaming meanwhile.
- **Quick starts:** a sub stream nobody watches any more keeps running for 30 s
  (`NVR_APP_WARM_SECS`), so paging back, switching sections or changing the layout restarts its
  tiles without the recorder starting the stream again (the player still waits for the camera's
  next keyframe). Only streams that really played are kept, at most 16 per recorder, none while
  one of that recorder's main streams is watched, and not for CP Plus private-protocol video (it
  keeps its own streams 30 s).
- **Pause** a camera, or **Pause all / Play all** from the toolbar. A paused camera sends no video
  at all. The choice is kept in the browser. A tab hidden for 30 s disconnects its live video.
- Live video through [go2rtc](https://github.com/AlexxIT/go2rtc). Without it, tiles refresh a
  picture every 2 seconds.
- **What each camera can do** is shown as small icons in the camera list and on each tile, and in
  words under **What this camera can do** in the camera details: sound (speaker), turns by itself
  (four arrows), zooms by itself (magnifier). No icon means the camera cannot do it.
- **Sound**: cameras that send sound get a speaker button on their tile. Only one camera is heard at
  a time; turning one on mutes the others. Sound is converted to AAC for the browser.
  CP Plus private-protocol video (`NVR_APP_CPPLUS_VIDEO`) carries sound only for streams whose
  audio is enabled on the recorder (`Encode.AudioEnable`); it arrives in the same stream as the
  video, so no extra request is sent to the recorder.
- **Zoom into the picture** works on every camera: scroll on the picture (or use **+** and **−** on
  the tile), drag to look around, click the **N.N×** badge to go back.
- **Save picture** takes a full-size picture. On a CP Plus over its private protocol the picture
  comes from a running video of that camera (either quality) when there is one; when every video
  place of the recorder is taken, it says so instead of waiting for a picture that cannot come.
- **Move** (pan, tilt and zoom of the camera itself) appears only on cameras whose recorder says
  they can. Hold an arrow to turn; the camera stops when you let go, or within about a second if the
  connection drops. The app asks each recorder once every 6 hours, one camera at a time.
- **Recorder settings and camera setup** (rename, time, add or change cameras) work for both CP Plus
  and Hikvision recorders. Finding new cameras on the network is CP Plus only.
- Keyboard shortcuts: press **?** in the app.

More documentation is in [docs/](docs/README.md): an overview, a setup guide with screenshots of the
recorder settings, and a technical deep dive.

## Requirements

- Node.js 20 or newer (or just Docker).
- For live video when running without Docker: go2rtc (`npm run setup` downloads it) and ffmpeg on
  the PATH. ffmpeg is only needed for recorders reached through the ISUP gateway.
- The machine must reach the recorder (same LAN, VPN), or the recorder must be able to dial the
  machine (remote modes). Check a local Hikvision with
  `curl http://<nvr-ip>/ISAPI/System/deviceInfo`: a `401 Unauthorized` reply means it is reachable.
- On the recorder: a user for this app, with HTTP/ISAPI and RTSP enabled (default ports 80 and 554).

## Run on your machine

```bash
npm install
npm run setup     # once: downloads go2rtc into ./bin for live video (optional)
npm start         # http://127.0.0.1:8787
```

Then click **+ Add**, enter the recorder details, press **Test connection**, then **Save**.

To try the UI without a recorder: `node scripts/mock-nvr.js` prints a port; add `127.0.0.1` with
that port, user `admin`, password `S3cret!pass`. `node scripts/mock-nvr.js dahua <folder with
cam1.jpg...>` starts a fake CP Plus recorder instead.

## Run on a server (Docker)

This is how test8.logimeter.com runs it: the app in Docker, Apache in front at `https://<host>/nvr/`
with a login, and (for Hikvision recorders at other sites) the ISUP gateway next to it.

1. **App only** (local recorders and CP Plus Auto Connect):

   ```bash
   docker compose up -d --build
   ```

   Port 7000 (Auto Connect) is published to the internet; the web UI only to `127.0.0.1:8787`.
   Edit `NVR_APP_ALLOWED_HOSTS` and `NVR_APP_BASE_PATH` in `docker-compose.yml` for your host.

2. **Web server in front:** `deploy/apache-nvr-viewer.conf` serves the UI at `/nvr/` behind Basic
   Auth and forwards the live-video WebSocket. The install steps are at the top of that file.
   Keep a login in front: the app has none of its own and stores recorder passwords.

3. **With the ISUP gateway** (Hikvision recorders at other sites):

   ```bash
   docker network create nvr-isup                 # once
   # start the gateway first: see ../isup-gateway/README.md
   cp deploy/isup.env.example deploy/isup.env      # set the token; chmod 600
   docker compose -f docker-compose.yml -f docker-compose.isup.yml up -d --build
   ```

4. **Firewall:** open only 7000/tcp (CP Plus), 7660/tcp+udp, 7661/tcp and 7662/tcp (ISUP; 7662
   carries recordings being played back) to the internet.
   Note that ports published by Docker bypass `ufw` on Ubuntu.

Saved recorders and views live in the `nvr-viewer-data` volume and survive rebuilds.

**Updating:** `docker compose ... up -d --build` again. Before that, keep the running image as a
rollback: `docker tag nvr-viewer:latest nvr-viewer:prev`. To roll back, start `nvr-viewer:prev`
with the same settings.

## Settings (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `NVR_APP_PORT` | `8787` | Web UI port |
| `NVR_APP_HOST` | `127.0.0.1` | Listen address. Keep it local unless you add your own login in front. |
| `NVR_APP_ALLOWED_HOSTS` | (none) | Comma-separated host names the UI may be opened by, besides IP addresses and `localhost` |
| `NVR_APP_DATA` | `./data` | Where saved recorders, views and the go2rtc config are written |
| `NVR_APP_TIMEOUT_MS` | `15000` | How long to wait for each recorder answer (2000 to 60000) |
| `NVR_APP_AUTOCONNECT_PORT` | `7000` | CP Plus Auto Connect listener (recorders dial in here). `0` turns it off. A recorder only gets the login once its certificate is approved on its page (Certificate › Approve); until then its dials are noted, not trusted. |
| `NVR_APP_ALLOW_LOCAL_RECORDERS` | (auto) | Whether a recorder may be at this computer's own address (127.x, localhost). By default only while `NVR_APP_HOST` is a local address (mock recorders); `1` or `0` overrides. Link-local and cloud metadata addresses are always refused. |
| `NVR_APP_BLOCK_PRIVATE_TARGETS` | off | `1` on a shared (multi-organisation) server: a recorder address on a private network (10.x, 172.16–31.x, 192.168.x, 100.64–127.x, fc00::/7), or a name that resolves to one, is refused on add, edit and Test connection, for every organisation but the platform one. Recorders that dial in (ISUP, Auto Connect) are never affected. Leave it off for a self-hosted server on your own network. |
| `NVR_APP_CPPLUS_VIDEO` | off | `1` plays CP Plus cameras over the recorder's private protocol instead of RTSP (also recorders at other sites over Auto Connect) |
| `NVR_APP_CPPLUS_MAX_STREAMS` | `2` | Most CP Plus videos at once from one recorder (1 to 16) |
| `NVR_APP_CPPLUS_PLAYBACK` | off | `1` plays and saves CP Plus recordings over the private protocol (needs `NVR_APP_CPPLUS_VIDEO`). Searching recordings works without it. **Not yet tried on a real recorder: the first real test needs the owner's approval** (see "CP Plus recordings") |
| `NVR_APP_CPPLUS_WRITES` | off | `1` lets **Change settings** write to CP Plus recorders. **Not yet tried on a real recorder: the first real write needs the owner's go-ahead** (see "Changing settings") |
| `NVR_APP_CPPLUS_SUBLINK_TLS` | on | Auto Connect video connections are encrypted (TLS, checked against the recorder's pinned certificate). `0` sends them in plaintext instead (fallback). |
| `NVR_APP_BASE_PATH` | (none) | Serve the app under a sub-path behind a reverse proxy, e.g. `/nvr` |
| `NVR_APP_ISUP_GATEWAY_URL` | (none) | ISUP gateway API, e.g. `http://isup-gateway:8081`. Off unless URL and token are set. |
| `NVR_APP_ISUP_GATEWAY_TOKEN` | (none) | The gateway's `GATEWAY_TOKEN` |
| `NVR_APP_ISUP_EVENTS` | off | `1` reads live events from the ISUP gateway (its `ISUP_ALARM_ENABLE=1`). Each recorder still has Live alerts off until an admin turns them on |
| `NVR_APP_ISUP_GATEWAY_WS_URL` | (none) | The gateway's talk socket, e.g. `ws://isup-gateway:8082`; two-way talk is off without it (and needs the gateway's `ISUP_TALK_ENABLE=1`) |
| `NVR_APP_ISUP_PORT` | `7660` | Only shown in the "add recorder" instructions |
| `NVR_APP_WARM_SECS` | `30` | Seconds an unwatched sub stream keeps running so a tile that comes back starts at once (0 to 300; `0` turns it off) |
| `NVR_APP_FAST_PROBE` | off | `1` gives ffmpeg a shorter first look (64 KB, 0.2–0.3 s) at ISUP and CP Plus live video. Saves part of a second per start; not yet tried on a real recorder |
| `NVR_APP_PREVIEWS` | off | `1` keeps a small picture of every camera every few minutes for the recordings timeline's hover previews |
| `NVR_APP_PREVIEWS_EVERY_SECS` | `150` | Seconds between two pictures of one camera (60 to 3600) |
| `NVR_APP_PREVIEWS_DAYS` | `7` | Days the pictures are kept (1 to 90) |
| `NVR_APP_PREVIEWS_MAX_MB` | `2048` | Most disk space the pictures may use; the oldest go first (50 to 100000) |
| `NVR_APP_PREVIEWS_DIR` | `<data>/previews` | Where the pictures are kept |
| `NVR_APP_KEEP_RECORDINGS` | on | `0` stops keeping watched recordings for a short while (speeds and instant skips then need a CP Plus, played by the recorder) |
| `NVR_APP_KEEP_RECORDINGS_MINS` | `15` | Minutes a watched recording is kept after its last use (1 to 120) |
| `NVR_APP_KEEP_RECORDINGS_MAX_MB` | `4096` | Most disk space they may use (500 to 100000) |
| `NVR_APP_KEEP_RECORDINGS_DIR` | `<data>/kept` | Where they are kept |
| `GO2RTC_BIN` | `./bin/go2rtc(.exe)` | go2rtc binary |
| `GO2RTC_API` | `http://127.0.0.1:1984` | go2rtc API address |
| `GO2RTC_VERSION` | latest | Release tag for `npm run setup` (the Docker image pins v1.11.0) |

## Adding a recorder

- **Local recorder:** its IP address and ports, and a user that exists on the recorder (not your
  cloud login). "Detect automatically" tries Hikvision first, then Dahua; a rejected login stops
  there. If the recorder's web page opens with `https://`, tick **Use HTTPS**.
- **Recorder at another site:** choose **At another site**, then the brand, and fill in the
  **Recorder ID**. The app shows the server address and port to set on the recorder:
  - CP Plus: user name and password as usual. On the recorder: Auto Connect, server `<host>`,
    port 7000, Registration ID = Recorder ID.
  - Hikvision: **no user name or password**. Type an **ISUP key** instead (8-32 characters, or
    press "Make a key"). On the recorder: Network > Advanced > Platform Access, ISUP 5.0, server
    `<host>`, port 7660, Device ID = Recorder ID, ISUP key = the same key. The app hands the keys
    to the ISUP gateway, so no server file needs editing.

Step-by-step with screenshots: [docs/setup-guide.md](docs/setup-guide.md).

## How it talks to a Hikvision recorder

| Feature | Recorder interface |
| --- | --- |
| Test connection | `GET /ISAPI/System/deviceInfo` (HTTP digest auth) |
| Camera list and status | `/ISAPI/ContentMgmt/InputProxy/channels` and `/channels/status` |
| Stream details | `/ISAPI/ContentMgmt/StreamingProxy/channels`, falling back to `/ISAPI/Streaming/channels` |
| Snapshots | `/ISAPI/Streaming/channels/<id>/picture` |
| Live video | `rtsp://<user>:<pass>@<nvr>:554/Streaming/Channels/<camera>01` (main) / `02` (sub) |

Over ISUP the same ISAPI calls are tunnelled through the gateway, and video comes from the gateway's
`/live` stream instead of RTSP.

ISAPI requests to one recorder run one at a time, so digest login counters stay in order;
Hikvision-platform recorders lock a user for about 30 minutes after several failed logins. To
protect that user, the app backs off: 60 s after a rejected login, 5 s after a timeout, failed
picture tiles are not retried automatically, and health checks stop after a rejected login until
you press **Check now** or **Reload**.

## Browser video

go2rtc plays each stream in the browser over MSE (WebSocket through the app's `/media` proxy).
Most recorders send **H.265** on the main stream, and ISUP recorders send it on both streams.
Chrome, Edge and Brave play H.265 directly, which costs the server almost nothing. A browser that
cannot play H.265 gets an H.264 copy that ffmpeg makes on the fly, at about half a CPU core per
camera. If a main stream stays black in such a browser, use **Standard** quality, or set the
camera's main stream to H.264 on the recorder.

## Live start times

**Status & help › Show technical tools › Live video start times** lists, per stream, how long the
server waited from the browser's request to go2rtc's first video segment, how long the browser
waited for its first picture, and how far behind the live edge it plays (sampled 10 s after the
start). Each start is also logged (`Live start nvr_…: first video after … ms`). The numbers are
kept in memory only.

- `GET /api/live-stats`: per stream `{ stream, recorder, cameraNo, quality, starts, failed,
  warmStarts, serverMs, browserMs, bufferMs }` (each `{ last, median, p90 }` in ms), plus
  `warm: { holdSecs, held }`.
- `POST /api/live-stats`: a tile's own numbers, `{ stream, firstFrameMs }` or `{ stream, bufferMs }`.
- `node scripts/measure-live-start.js <app url> <stream> [times] [gap s]` times starts from the
  command line, the way a tile asks (read only). A gap over `NVR_APP_WARM_SECS` measures cold starts.
- The full camera-to-screen delay: **Show a clock** in the same panel, put a camera tile beside it
  and take one screenshot; the camera's time stamp minus the clock is the delay.

## Timeline previews

With `NVR_APP_PREVIEWS=1` the app keeps its own small picture of every camera every 2.5 minutes
(about 15 KB each: 320 px wide when ffmpeg is there, otherwise the sub stream's picture as the
recorder sends it). Hovering a day bar in **Recordings** then shows the picture nearest that
moment, and says when it is from another time. Pictures exist only from the moment this was
turned on; the recorder's own recordings are not read for them.

- **Which recorders:** Hikvision and recorders reached over RTSP get the sub stream's still
  picture. CP Plus private-protocol video gets pictures only while a camera is watched (a still
  picture there starts a stream and takes one of the recorder's places); a CP Plus at another
  site without private video gets none.
- **Gentle on the recorders:** one recorder's cameras are asked one at a time (a Hikvision over
  ISUP takes about 5.6 s per picture, so 21 cameras take about 2 minutes). A camera someone is
  watching gives its picture from the running live video instead, without asking the recorder.
  Offline cameras are skipped; a recorder that does not answer is left alone for 5 minutes; one
  that rejects the login gets no more requests until it is edited (no account lockout).
- **Disk:** about 150 MB a day for 21 cameras; older than `NVR_APP_PREVIEWS_DAYS`, over
  `NVR_APP_PREVIEWS_MAX_MB`, or of a removed recorder are deleted every hour.
- **Time:** the picture is stamped with the server's clock; the browser turns the bar's
  recorder-clock time into real time with its own time zone, as the rest of Recordings does.
- `GET /api/previews`: `{ enabled, everySecs, keepDays, maxMb, maxGapMs, files, bytes, recorders }`.
- `GET /api/nvrs/<id>/previews/<camera>?at=<ms since 1970>`: the nearest picture (JPEG, its time
  in `X-Preview-At`), or 404 `NO_PREVIEW` when none is within 3 intervals (at least 10 minutes);
  404 `PREVIEWS_OFF` when the feature is off.
- `GET /api/nvrs/<id>/previews/<camera>/times?from=<ms>&to=<ms>` (at most two days): the times
  that have a picture.

## Events

**Recordings › Events** lists what a recorder logged on the chosen day: motion, alarms and smart
events, camera and network problems, disk and temperature warnings, and (when asked for) logins
and setting changes. A start and its end become one line with how long it lasted. The log is read
when the page asks; nothing is subscribed to on the recorder and nothing is changed.

- **Hikvision:** `POST /ISAPI/ContentMgmt/logSearch` (also over ISUP), only the log types the
  filter needs (Alarm and Exception for "All events"; the Operation log, which also lists every
  remote request, only for logins and setting changes). Firmware that refuses a typed search gets
  the whole log, filtered here. With one camera chosen (up to 4 through the API) its motion, alarm
  and event recordings are added from the recording search. Clicking an event with a camera plays
  its recording from 5 s before it.
- **CP Plus:** the recorder's log over its private-protocol session, with exactly the sequence
  proven on the link: `log.startFind` (`Translate`, `Order: Ascent`), `log.doSeekFind` in pages of
  100, `log.stopFind`. No recordings to jump to yet.
- At most 2000 entries per search; more is marked as cut short.
- `GET /api/nvrs/<id>/events?from=<clock>&to=<clock>[&type=<kind>][&camera=<n[,n]>]` (one day at
  most; `type` is `all`, `motion`, `alarm`, `problems`, `recorder` or `access`):
  `{ from, to, type, playback, truncated, notes, events: [{ time, end, category, label, cameraNo,
  detail, source }] }` with times on the recorder's clock; `source` is `log` or `recording`.

## CP Plus recordings

**Recordings** works for CP Plus recorders over the private protocol, directly or over Auto
Connect, with the same day bar, player, Save part of a recording and Several cameras tabs as
Hikvision. Every request below is one the recorder's own app (KVMS) was seen sending.

- **Search** (always on): `mediaFileFind.factory.create`, `findFile` (main stream, `dav` files,
  0-based channel), `findNextFile` in pages of 32 (at most 40 pages), `close`, `destroy`. A
  "nothing recorded" answer (`285409284`) is an empty day, not an error.
- **Play** (`NVR_APP_CPPLUS_PLAYBACK=1`): one more video connection, as for live (TLS over Auto
  Connect while `NVR_APP_CPPLUS_SUBLINK_TLS` is on), then `PlayBack.Stop` and `PlayBack.General`
  with the file found at that time. Nothing is asked of the recorder until go2rtc reads the stream.
  A file plays to its end, then the player carries on with the next part of the day bar. Seeking
  starts a new session from the new time.
- **Speed and pause:** 1/8× to 8× (`CtlSpeed`), pause and resume (`Pause`) are sent to the
  recorder; the app rewrites the video's time stamps so the browser plays at the speed the
  recorder sends.
- **Save part of a recording:** `PlayBack.download` from the chosen start to its end, saved as MP4
  as for Hikvision. The recorder sends this faster than real time.
- Play and save share the recorder's video places (`NVR_APP_CPPLUS_MAX_STREAMS`) and the gentle
  start gap with live video.
- **Not sent:** KVMS adds `cipher` and `salt` lines to `PlayBack.General`; this app leaves them
  out, as its live video already does with `Monitor.General`. **Whether the recorder accepts
  that has not been tried. The first test on a real recorder needs the owner's approval**; until
  then the flag stays off.
- `POST /api/nvrs/<id>/playback/<stream>/control` with `{ speed?, paused? }` (speed one of
  0.125, 0.25, 0.5, 1, 2, 4, 8): 409 `NOT_SUPPORTED` for recorders whose speed is not controlled
  by the server. `GET /api/nvrs/<id>/recordings/support` says `controls: true` when it is.

## Month calendar of recordings

Beside the day bar, a month calendar marks the days the chosen camera has recordings on; today
is ringed, the arrows change month, and a click (or arrow keys and Enter) loads that day. With
"All cameras" it asks nothing and says to choose one camera.

`GET /api/nvrs/<id>/recordings/calendar?camera=<n>&month=YYYY-MM` answers
`{ camera, month, days: [11, 12, 21], source, cached }`. `source` is `fast` when the recorder
answered the whole month at once and `fallback` when each day was searched. A past month is kept
for 6 hours, the current month for 2 minutes; a recorder that refused the fast way is not asked
it again for 30 minutes.

- **CP Plus, fast:** the binary frame KVMS sends (32 bytes: `0xa5`, camera number 1-based at byte
  8, year little-endian at 9-10, month at 11, the constant 1 at 20). The recorder answers `0xb6`
  with 96 bytes, one per day (non-zero = recorded). The answer carries no id, so these go one at a
  time on a session, and a late answer is dropped rather than given to the next request.
- **CP Plus, fallback** (no answer in time): the usual `mediaFileFind` sequence for each day up to
  today, reading one page at most.
- **Hikvision, fast:** `POST /ISAPI/ContentMgmt/record/tracks/<camera>01/dailyDistribution`
  with `<trackDailyParam><year>…</year><monthOfYear>…</monthOfYear></trackDailyParam>` (a read),
  directly or through the ISUP gateway.
- **Hikvision, fallback** (the recorder refuses it): one `CMSearchDescription` per day asking for a
  single result.

## Several cameras together

**Recordings › Several cameras** plays 2 to 4 cameras of a Hikvision (or, with `NVR_APP_CPPLUS_PLAYBACK`, CP Plus) recorder on one clock: one
day bar (the recordings of every chosen camera), and seek, pause and the jump buttons act on all
of them.

- **From the recorder:** one play session per camera, opened one after another. Where the
  recorder is reached directly and kept the sub stream's recording (track `<n>02`; one small
  search, remembered for 10 minutes per hour of the day), that smaller recording is played, which
  is gentler on the office upload. Over ISUP the gateway plays the main stream. The recorder sends
  at the video's own pace, so these play at normal speed; a camera that falls more than 3 s behind
  is restarted ahead of the others, at most twice per seek.
- **Save and play at any speed:** saves the same 1, 2 or 5 minutes of each camera as MP4 on this
  server (as Save part of a recording does), then plays them in step at 1/8× to 8×.
- `POST /api/nvrs/<id>/playback` takes an optional `quality`: `main` (default) or `sub`. The answer
  says which one plays (`quality`); `sub` falls back to `main` where the recorder has no sub-stream
  recording at that time.

## Health and settings (read only)

A recorder's **⋯ › Health and settings** window shows, without changing anything (changes are
made only under its "Change settings" part, see "Changing settings"):

- **Hikvision** (ISAPI GETs, also over ISUP), one request at a time: recording on/off and online
  per camera (`/ISAPI/System/workingstatus`), disks (`/ISAPI/ContentMgmt/Storage`), CPU, memory,
  uptime and temperature where the firmware gives them (`/ISAPI/System/status`), record schedules
  (`/ISAPI/ContentMgmt/record/tracks`), users with their level only, never a password
  (`/ISAPI/Security/users`), network ports (`/ISAPI/System/Network/interfaces`); and for a chosen
  camera its streams, motion detection, picture (`/ISAPI/Image/channels/<n>`) and on-screen text.
  A part the recorder does not offer says "Not available on this recorder"; if the recorder stops
  answering, the rest is not asked.
- **CP Plus** (private-protocol session, also over Auto Connect), one read at a time, each with
  exactly the method and parameters the recorder's own web page sends: camera states (the
  camera-list reads); disks (`StorageDeviceManager.getDeviceInfos`); name, model, firmware and
  clock (device info, `General`, `global.getCurrentTime`); the last day's temperature, disk and
  restart entries from its log (`log.*`, as for Events); and as settings the record plan
  (`Record`, `RecordMode`), storage rules (`StorageGroup`, `HardDisk`), user groups (names and
  descriptions only, `userManager.getGroupInfoAll`), network (`Network`) and remote access
  (`DVRIP`, `DVRIP.getAutoRegisterState`, `DDNS`, `Email`; ports, servers and on/off only, never
  a user name or password). For a chosen camera: streams (`Encode`), picture (`VideoColor`,
  `VideoInOptions`), motion detection (`MotionDetect`) and text on the picture (`VideoWidget`).
  Several of these answers were only seen encrypted, so they are read as Dahua documents them and
  anything unexpected is left blank. Nothing is written (`setConfig` is never sent).
- `GET /api/nvrs/<id>/recorder-health`: `{ vendor, sections: { <part>: { available, data } or
  { available: false, reason } } }`.
- `GET /api/nvrs/<id>/camera-settings/<camera>`: `{ vendor, cameraNo, sections, message? }`.

## Live alerts and talk (Hikvision at other sites)

Both go through the [ISUP gateway](../isup-gateway/README.md) and are off unless set up
(`NVR_APP_ISUP_EVENTS=1`, `NVR_APP_ISUP_GATEWAY_WS_URL`) and offered by the gateway's `/health`.
The gateway token stays on this server; the browser only talks to this app.

- **Live alerts** are off for every recorder until an admin opens **⋯ › Live alerts…**, chooses
  kinds (motion, video loss, camera covered, line crossing, intrusion, disk full or error) and
  turns them on. A recorder reports an event only when its trigger notifies the "surveillance
  centre", so turning alerts on changes the recorder, after a confirmation: the app reads
  `GET /ISAPI/Event/triggers` and keeps it, then for each trigger of a chosen kind reads it, keeps
  it, `PUT`s it back with only
  `<EventTriggerNotification><id>center</id><notificationMethod>center</notificationMethod><notificationRecurrence>beginning</notificationRecurrence></EventTriggerNotification>`
  added, and reads it back. Each trigger is marked as changed before its `PUT`, so one whose
  answer is lost is still put back later. Triggers that already notified are left alone.
  **Turn off** reads each kept trigger (`<data>/live-alerts.json`): if it is still what alerts
  wrote, the kept document is put back; if it was changed on the recorder since, only the centre
  notification is taken out (or nothing, when that is gone already); then the whole document is
  read back and compared. The recorder's serial number is kept with the backup, and nothing is
  written to a recorder with another one. While triggers are still changed, the recorder's brand,
  address or Registration ID can't be edited and removing it asks first.
  **This write has not been tried on a real recorder yet.**
- One server-side reader keeps `GET /events/stream` open: new events only when it starts, then
  `?since=` after a break (from the start of the gateway's new numbers when the gateway has
  restarted); events seen already are skipped. Alerts
  of recorders that opted in, of the chosen kinds, appear under the bell in the top bar and as a
  short message in the corner. Desktop notifications are each person's choice on their own
  computer (a tick under the bell, with the browser's permission).
- **Talk** (**⋯ › Talk…**) is offered when the gateway says talk is on; only channels the
  recorder reports as G.711 are offered. Hold the button to speak: the microphone is sent as
  G.711 µ-law, 8 kHz, in 20 ms frames, over `ws(s)://<this app>/api/nvrs/<id>/talk/<channel>`,
  which this server relays to the gateway with its token. The recorder's audio is played back.
  The recorder needs a speaker on its audio-out port and must be listed in the gateway's
  `ISUP_TALK_DEVICES`. One talk per recorder and four at once on this server; a gateway that
  doesn't open the link within 10 s is given up on.
- `GET /api/alerts`, `GET /api/alerts/stream` (Server-Sent Events), `GET|PUT /api/nvrs/<id>/live-alerts`
  (`{ enabled: true, types, confirm: true }` or `{ enabled: false }`; 409 `CONFIRM_REQUIRED`
  without the confirmation), `GET /api/nvrs/<id>/live-alerts/triggers` (read only),
  `GET /api/nvrs/<id>/talk`.

## Changing settings

**⋯ › Health and settings › Change settings** (and **Change this camera** under a chosen camera)
changes one setting at a time, the same way for both brands:

1. The setting's whole document is read and kept on this server (`<data>/settings-backups/`,
   file mode 600; never sent to the browser) before anything is written.
2. One field is changed and the whole document is written back: for CP Plus exactly as the
   recorder's own web page does when Apply is pressed (`configManager.setConfig { name, table,
   options: [] }`, with `channel` for a camera's picture and streams, and
   `configManager.setChannelConfig { name, table: [entry], channels: [n], options: [] }` for motion
   detection); for Hikvision the page's ISAPI document with one element changed (PUT).
3. The setting is read back. If the recorder did not keep the new value, the previous document
   is written again and the page says so. If the link breaks after the write was sent, the
   setting is read again a few times: the new value counts as changed, anything else is put
   back, and if the recorder can't be read the page says the outcome is unknown. **Undo** puts
   the old value back the same way (as a change of its own), unless the setting was changed
   again since; a failed Undo can be tried again.
4. Settings that change how the recorder is reached (IP address, gateway, DHCP, ports, Auto
   Connect) show a warning and need a confirmation. A recorder usually drops off and comes back
   within a minute after such a change (a CP Plus re-registered twice within a minute after its
   Auto Connect page was applied); the page shows "reconnecting" and, after 2 minutes without
   it, says plainly that it has not come back.
5. **Back up all settings** keeps every document the change list uses (recorder-wide and per
   camera); **Restore** writes back what differs, network parts last and only after a
   confirmation, and backs up the current settings first. Parts that can't be read now are not
   written; if the link breaks part way, the parts not reached are listed.
6. Every backup and change keeps the recorder's serial number: Undo and Restore refuse a recorder
   with another one. Removing a recorder, or changing its brand, address or Registration ID,
   deletes its backups (they may hold its e-mail or DDNS passwords).

What can be changed: recorder name; CP Plus also overwrite when full, disk sleep, e-mail alerts,
Auto Connect on/off, server and port, the recorder's TCP port, IP address, gateway and DHCP; per
camera its name, brightness, contrast, saturation, day/night, motion detection, name and time on
the picture, main and sub stream frame rate and bit rate, recording mode and pre-record.
Hikvision: recorder name, IP address, gateway and addressing; per camera brightness, contrast,
saturation, motion detection and the name and time on the picture.

CP Plus changes are off unless `NVR_APP_CPPLUS_WRITES=1`; the write shapes come from pressing
Apply without changes on every page of the recorder's web interface, and **the first real write
needs the owner's go-ahead**. Never sent: `RemoteDevicePreview.deleteCamera` (the web page sends
it when the Add IP camera page opens; it only clears a preview).

- `GET /api/nvrs/<id>/editable[?camera=<n>][&values=1]`: `{ reason, fields, values }`.
- `POST /api/nvrs/<id>/changes` `{ field, camera?, value, confirm? }`: 201 with `{ id, field, from, to,
  status, message, undoable }` (`status`: `applied`, `unchanged`, `reverted`, `revert-failed`,
  `failed`, `reconnecting`, `not-back`, `not-applied`, `undone`); 409 `CONFIRM_REQUIRED` with
  `warning` for network settings sent without `confirm: true`.
- `GET /api/nvrs/<id>/changes[/<change>]`, `POST /api/nvrs/<id>/changes/<change>/undo`.
- `GET|POST /api/nvrs/<id>/settings-backups`, `POST /api/nvrs/<id>/settings-backups/<b>/restore`.

## Security notes

- The server listens on `127.0.0.1` only (in Docker: published to the host's localhost only).
- Other websites open in the same browser cannot use the app: requests that change something must
  come from the app's own page and send JSON, and unknown host names are refused (DNS rebinding).
- go2rtc listens on localhost only: its API, and an RTSP server on `127.0.0.1:8554` used only for
  the H.264 fallback. Its API gets a new random username and password at every start. The browser
  never talks to go2rtc directly; the app proxies only the player page and the live WebSocket under
  `/media`, and only for streams the app registered.
- Recorder passwords are stored in `data/nvrs.json` (file mode 600 where supported), are never sent
  to the browser, and are removed from go2rtc's log lines.
- The ISUP gateway token is kept in an env file (mode 600), never in the image, and is masked in
  logs. ISUP keys are stored with the recorder in `data/nvrs.json`, never sent to the browser
  (it only learns whether a key is saved), and never logged by the app or the gateway.
- HTTPS to a recorder skips certificate checks, because recorders use self-signed certificates.
  Use it only on a LAN or VPN.

## Tests

```bash
npm test
npm run test:coverage
```

The tests run against built-in mock recorders and need no hardware.

## Project layout

| Folder | What is in it |
| --- | --- |
| `src/` | Server: drivers per brand (`drivers/`), CP Plus protocol and Auto Connect (`cpplus/`), ISUP gateway client (`isup/`), go2rtc control (`media/`), web routes (`web/`) |
| `public/` | The browser app (plain JavaScript modules and CSS, no build step) |
| `test/` | Node test runner tests |
| `scripts/` | go2rtc download, mock recorders, protocol probes, icon builder |
| `deploy/` | Apache snippet and the ISUP settings template |
| `docs/` | Overview, setup guide, technical deep dive |
