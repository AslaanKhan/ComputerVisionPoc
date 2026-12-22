# ISUP gateway

Lets NVR Viewer use Hikvision, Prama and HiLook recorders that sit at another site. The
recorder dials out to this gateway over Hikvision's ISUP 5.0 ("Platform Access"), much like
CP Plus Auto Connect. No VPN, no port forwarding at the site and no Hik-Connect cloud.

| Need | How |
|---|---|
| Registration | The recorder dials TCP/UDP 7660 and proves itself with its ISUP key. Each recorder's key is typed in NVR Viewer, which hands the list to the gateway. A recorder with no key there is refused, unless the optional shared `ISUP_KEY` applies to it. |
| Recorder API (ISAPI) | Requests are tunnelled over the recorder's ISUP session, so NVR Viewer's normal Hikvision driver works unchanged. |
| Live video | On request the recorder uploads MPEG-PS (H.265) to TCP 7661. It is served at `/live/<id>/<stream>`, and NVR Viewer's go2rtc passes it to the browser. |
| Recordings | On request the recorder plays a recording from a time (its own clock) and uploads it as MPEG-PS to TCP 7662. It is served at `/playback/<id>/<channel>?start=&end=`; a seek is a new request. The video stays on the recorder. |
| Snapshots | Decoded from keyframes of the sub-stream by ffmpeg. Picture requests over ISUP make some recorders drop their session, so they are never sent to the device. |
| Live events (off by default) | An ISUP alarm server on 7663. Each recorder is told its address when it registers; motion, video loss, tamper, disk, line crossing, intrusion and recorder-health reports become JSON at `/events` and `/events/stream` (SSE). See "Live events". |
| Two-way talk (off by default) | G.711 audio over a WebSocket (internal port 8082), relayed to the recorder's voice link on TCP 7664. Only recorders listed in `ISUP_TALK_DEVICES`. See "Two-way talk". |

It is a small C++ service built on Hikvision's ISUP SDK, and it runs only inside its Docker
container. A pure-Node replacement ("Path 1") is planned; once it exists, this service and the SDK
go away.

## 1. Get the SDK (not included)

The SDK is Hikvision's property and is not shipped with this code. Download it into `sdk/`:

```bash
sh scripts/fetch-sdk.sh
```

It fetches the Linux x64 libraries (NuGet package `quicknv.hikvisionisupsdk.native` 1.0.3, an
unofficial mirror) and the headers (`github.com/135356/hikvision_isup`), and checks every file
against the checksum the gateway was built and tested with. See `sdk/PROVENANCE.txt`. Needs curl,
sha256sum and unzip (or python3); on Windows run it in Git Bash or WSL.

## 2. Settings

```bash
cp gateway.env.example gateway.env    # then edit; chmod 600 gateway.env on a server
```

| Variable | Purpose |
|---|---|
| `ISUP_PUBLIC_IP` | Required. The address recorders reach this server on; they are told to send video there. |
| `GATEWAY_TOKEN` | Required. 16+ characters (`openssl rand -hex 24`). The same value goes into NVR Viewer as `NVR_APP_ISUP_GATEWAY_TOKEN`. |
| `ISUP_KEY` | Optional. A shared key for recorders that have no key of their own in NVR Viewer. Leave it empty when every recorder has its own key. |
| `ISUP_DEVICES` | Optional. Comma-separated device IDs allowed to use the shared `ISUP_KEY`. Empty: any device that knows it. |
| `ISUP_CMS_PORT`, `ISUP_SMS_PORT`, `ISUP_PLAYBACK_PORT`, `GATEWAY_HTTP_PORT` | Ports, default 7660, 7661, 7662, 8081. |
| `ISUP_SDK_LOG` | Set to `1` to write the SDK's debug log to `/tmp/sdklog` in the container. |
| `ISUP_ALARM_ENABLE` | `1` turns on live events (alarm server). Default off. |
| `ISUP_ALARM_MODE` | `mqtt` (default; TCP), `tcp` (TCP and UDP) or `udp`. Sent to the recorder as its alarm server type. |
| `ISUP_ALARM_PORT`, `ISUP_EVENTS_BUFFER` | Alarm server port (default 7663) and how many events are kept in memory (default 1000). |
| `ISUP_TALK_ENABLE` | `1` turns on two-way talk. Default off. |
| `ISUP_TALK_DEVICES` | Comma-separated device IDs that may receive audio. Empty (default): none, even with talk on. |
| `ISUP_TALK_PORT`, `GATEWAY_WS_PORT` | The recorder's voice link (default 7664, public) and the talk WebSocket API (default 8082, internal only). |

`gateway.env` is never committed and never copied into the image (`.dockerignore`).

## 3. Run

- **On your machine, for testing:** `docker compose up -d --build`. The API is on
  `127.0.0.1:8081`; point a recorder on your LAN at this machine's IP, port 7660.
- **On the server:**
  1. `docker network create nvr-isup` (once).
  2. `docker compose -f deploy/compose.server.yaml up -d --build`
  3. Start NVR Viewer on the same network with the gateway URL and token: see
     `../nvr-viewer/README.md`, "Run on a server", step 3.
  4. Open 7660/tcp, 7660/udp, 7661/tcp and 7662/tcp to the internet (Docker's published
     ports bypass ufw, as 7660/7661 already do on test8; open them in any cloud firewall too). The API (8081) stays on the private
     `nvr-isup` network and is not published.
  5. Only when turning on events: open 7663/tcp (and 7663/udp for `ISUP_ALARM_MODE=tcp` or
     `udp`). Only when turning on talk: open 7664/tcp. Never open 8082 (the talk WebSocket API
     is internal, like 8081).

The container runs as a non-root user with all capabilities dropped, a read-only file system and a
4 GB memory cap. Logs: `docker logs isup-gateway` ("device online: ...", "live start ...").

## 4. On the recorder

Go to Configuration > Network > Advanced > Platform Access, and set:

- Mode: ISUP, version 5.0, Enable ticked. (On many firmwares this turns Hik-Connect off.)
- Server address: the server's address. Port: 7660.
- Device ID: the same ID typed as "Recorder ID" in NVR Viewer (letters, digits, `-` and `_`).
- ISUP key: the same key typed for this recorder in NVR Viewer (8 to 32 characters). NVR Viewer's
  "Make a key" button makes one. Older setups can use the shared `ISUP_KEY` instead.

NVR Viewer sends every recorder's key to the gateway at start, after every change, and every 30
seconds (so a restarted gateway gets them back within half a minute). The gateway keeps them in
memory only. Its log says which key a recorder was checked against (`its own key` or `the shared
ISUP_KEY`) and never prints a key. A changed or removed key applies at the recorder's next registration:
a recorder already online stays online until it reconnects (restart the gateway to force it).

Within a minute `docker logs isup-gateway` shows `device online: <id>`, and the recorder's
Platform Access page shows "Online".

## API (internal network only)

Every call except `/health` needs `Authorization: Bearer $GATEWAY_TOKEN`.

```
GET  /health
GET  /devices                         connected devices (JSON)
PUT  /devices/keys                    replace the per-recorder keys: text/plain, one
                                      "<deviceId><TAB><key>" line each; answers {"devices":N}
ANY  /isapi/<deviceId>/ISAPI/...      ISAPI request; ResponseStatus mapped to HTTP status
GET  /snapshot/<deviceId>/<streamId>  JPEG ("101" = camera 1 main, "102" = camera 1 sub)
GET  /live/<deviceId>/<streamId>      live MPEG-PS, chunked (also accepts ?token= for go2rtc)
GET  /playback/<deviceId>/<channel>?start=YYYYMMDDTHHMMSS&end=YYYYMMDDTHHMMSS
                                      a recording, MPEG-PS, chunked (also ?token=); times on
                                      the recorder's clock, at most a day; ends when the client
                                      goes away, the recorder finishes or sends nothing for 30 s
GET  /events?since=<seq>&limit=<n>&device=<id>
                                      events newer than seq (oldest first, at most 500):
                                      {"events":[...],"latest":N,"next":N,"missed":bool}
GET  /events/stream?since=<seq>&device=<id>
                                      Server-Sent Events, "event: alarm" with the same JSON;
                                      honours Last-Event-ID; ": keepalive" every 15 s; at most 8
GET  /talk/<deviceId>/channels        read-only GET /ISAPI/System/TwoWayAudio/channels as JSON
WS   :8082 /talk/<deviceId>/<channel>?codec=g711u|g711a
                                      two-way talk (separate internal port, Bearer token)
```

`/health` answers `{"ok":true,"playback":true,"events":false,"talk":false}`: each flag is true
when that listener is running. NVR Viewer reads it to know what this gateway offers. At most 8
recordings play at once. Opens are serialised until the recorder links its upload (that is how
links are matched); a newer request for the same recorder and channel makes a waiting one give
up with 409. A viewer that falls behind pauses the recorder's upload (above 8 MB queued) and
resumes it below 2 MB.

Errors: 409 a playback replaced by a newer one, 400 a bad key list (the line number is given), 503 the recorder is not connected, 429 busy, 502 the recorder did not answer, 504 no picture
yet, 404 not supported, 403 refused, 401 wrong token.

## Live events (ISUP_ALARM_ENABLE=1)

The gateway runs an ISUP alarm server (`NET_EALARM_StartListen`) on `ISUP_ALARM_PORT` and, in
its reply to every registration, gives the recorder that address (`struTCPAlarmSever`,
`struUDPAlarmSever`, `dwAlarmServerType`: 2 MQTT, 1 TCP+UDP, 0 UDP). A recorder learns it at its
next registration, so restart the gateway (or wait for a reconnect) after turning events on.
Recorder session keys are handed to the alarm side as well (ISUP 5.0 seals alarms with them).

One event:

```json
{"seq":12,"receivedAt":1766300000123,"deviceId":"J13218363","type":"motion","state":"start",
 "channel":3,"deviceTime":"2026-12-21T10:15:00+05:30","utcOffset":"+05:30","rawType":"VMD",
 "source":"isapi-xml","description":"Motion alarm","retransmitted":false,"serial":"...",
 "detail":{}}
```

- `type`: `motion`, `videoLoss`, `tamper`, `hddFull`, `hddError`, `lineCrossing`, `intrusion`,
  `regionEntrance`, `regionExit`, `alarmInput`, `faceDetection`, `sceneChange`, `defocus`,
  `audioException`, `illegalAccess`, `recordException`, `networkDisconnected`, `ipConflict`,
  `videoMismatch`, `badVideo`, `pir`, `loitering`, `crowd`, `fastMoving`, `parking`,
  `objectLeft`, `objectTaken`; recorder health: `deviceStatus`, `channelStatus`, `hddStatus`,
  `deviceHealth` (CPU, memory, chassis/backplane temperature), `channelHealth`, `hddHealth`;
  anything else `other` (see `rawType`).
- `state`: `start`, `stop` or `pulse` (a one-off report). `channel` 0 = no channel.
- `deviceTime` is the recorder's own clock; `receivedAt` is the gateway's (unix ms).
- `detail` carries per-type fields, e.g. `{"disk":2}`, `{"alarmInput":1}`,
  `{"disk":1,"capacityMB":4000000,"status":2,"statusText":"abnormal"}`.
- `deviceId` comes from the alarm, or from the recorder serial sent with it (matched to the
  registration); "" when neither is known.
- Pictures attached to alarms are never read or stored.

The ring keeps the last `ISUP_EVENTS_BUFFER` events in memory only (gone on restart). Poll with
`GET /events?since=<next from the last answer>`; `missed: true` means events were pushed out
of the ring before you read them. Or keep `GET /events/stream` open (SSE).

**The recorder decides what it sends.** It reports an event type only when that type's linkage
includes "Notify surveillance center". Reading that is safe; changing it is a recorder write and
is not done by this gateway:

- Read: `GET /isapi/<deviceId>/ISAPI/Event/triggers` (all), or `.../ISAPI/Event/triggers/<id>`
  (e.g. `VMD-1`). A trigger notifies the platform when its `EventTriggerNotificationList` has an
  entry with `<notificationMethod>center</notificationMethod>`.
- Write (needs approval): `PUT /ISAPI/Event/triggers/<id>` with the exact document the GET
  returned plus one entry in `EventTriggerNotificationList`:
  `<EventTriggerNotification><id>center</id><notificationMethod>center</notificationMethod><notificationRecurrence>beginning</notificationRecurrence></EventTriggerNotification>`.
  One PUT per trigger: typically `VMD-<ch>` (motion), `videoloss-<ch>`, `tamper-<ch>`,
  `linedetection-<ch>`, `fielddetection-<ch>`, and the exceptions `diskfull`, `diskerror`. Use
  the ids the GET returns; names vary by firmware.

## Two-way talk (ISUP_TALK_ENABLE=1 and ISUP_TALK_DEVICES)

```
client --WebSocket :8082--> gateway --ISUP CMS: StartVoiceWithStmServer + StartPushVoiceStream--> recorder
                            gateway <--voice link, TCP :7664 (NET_ESTREAM_StartListenVoiceTalk)-- recorder
```

1. Upgrade `GET ws://<gateway>:8082/talk/<deviceId>/<channel>?codec=g711u` (or `g711a`) with
   `Authorization: Bearer $GATEWAY_TOKEN`. Refused before the upgrade with 401 (token), 404
   (path), 503 (talk off or recorder offline), 403 (not in `ISUP_TALK_DEVICES`), 400 (codec),
   429 (more than 4 talks).
2. Read-only check: the gateway reads `GET /ISAPI/System/TwoWayAudio/channels`; a channel not
   listed there ends the session with `{"type":"error",...}` and close code 4404.
3. It opens talk; once the recorder links: `{"type":"ready","codec":"g711u","deviceCodec":"g711a","sampleRate":8000,"frameBytes":160}`.
   A recorder whose talk codec is not G.711 is refused (error, close 4502).
4. Client sends binary G.711 in its codec, 8 kHz mono, in real time (20-40 ms per message is
   right). The gateway converts µ-law/A-law if needed and sends 160-byte (20 ms) frames.
5. The recorder's audio comes back as binary in the client's codec.
6. `{"type":"stop"}` or closing the socket ends it; so do 60 s without audio either way, 30
   minutes in total, the recorder going offline. The last text message is
   `{"type":"closed","reason":"..."}`.

`GET /talk/<deviceId>/channels` answers
`{"channels":[{"id":1,"enabled":false,"codec":"G.711ulaw","g711":true,"inputType":"MicIn"}]}`.

Recorder side: sending audio is itself the action that needs approval (that is why
`ISUP_TALK_DEVICES` is empty by default). If a channel reports a codec other than G.711, the
write that would change it is `PUT /ISAPI/System/TwoWayAudio/channels/<id>` with the GET's
document and `<audioCompressionType>G.711ulaw</audioCompressionType>`; it is not done here. The
NVR's talk channel is its own audio-out port: a speaker must be wired to it.

## What NVR Viewer needs to use this (not wired yet)

- Read `/health`: show event and talk features only when `events` / `talk` are true.
- **Events:** one server-side SSE client per gateway on `GET /events/stream` (Bearer token; keep
  the last `id` and reconnect with `?since=`), or poll `GET /events?since=` every few seconds.
  Map `deviceId` to the recorder whose "Recorder ID" it is, and fan events out to browsers over
  NVR Viewer's own SSE/WebSocket. Event history across restarts is NVR Viewer's to store.
- **Talk:** browser `getUserMedia` → resample to 8 kHz mono → G.711 µ-law (or send 16-bit PCM
  and encode on the server) → NVR Viewer WebSocket → relayed to
  `ws://isup-gateway:8082/talk/<deviceId>/<channel>?codec=g711u` with the Bearer header (the token
  never reaches the browser). Decode the returned µ-law for playback. Offer the talk button only
  for channels with `"g711":true` from `/talk/<deviceId>/channels`; push-to-talk is advised.
  A new setting is needed for the WebSocket address (e.g. `NVR_APP_ISUP_GATEWAY_WS_URL`, default
  the gateway host on port 8082).

## Things learned about the recorders (save yourself the time)

- ISAPI picture requests over ISUP make the tested recorder (DS-7632NI-K2, V4.31) drop its session.
- Errors come back as `ResponseStatus` XML inside an HTTP 200.
- The SDK loads `./HCAapSDKCom/libSystemTransform.so` relative to the working directory, so the
  image's `WORKDIR` must be `/opt/isup/lib`, or video links silently never arrive.
- The video link callback has an empty device ID; links are matched to the one pending session.
- The protocol version field is ASCII `"5.0"`.

## Code

| File | What it does |
|---|---|
| `src/main.cpp` | HTTP API (cpp-httplib), token check, ISAPI passthrough and status mapping |
| `src/registry.cpp` | Registration callbacks: allow-list, key, session key, online/offline |
| `src/live.cpp` | Live sessions: start/stop streams, match video links, buffer chunks |
| `src/playback.cpp` | Playback sessions: start by time, match playback links, buffer and pace chunks |
| `tests/*.cpp` | Unit tests (see Tests) |
| `src/snapshot.cpp` | One ffmpeg decoder per camera that keeps the latest keyframe as JPEG |
| `src/isapi.cpp` | The ISAPI passthrough call and the ResponseStatus to HTTP status mapping |
| `src/events.cpp` | Event parsers (EHome alarm fields, ISAPI XML and JSON), event JSON, the in-memory ring |
| `src/events_api.cpp` | `/events` and `/events/stream` (no SDK) |
| `src/alarm.cpp` | ISUP alarm server (`NET_EALARM_*`), session keys, the alarm address in the registration reply |
| `src/ws.cpp` | Minimal RFC 6455 WebSocket server (SHA-1, frames, handshake), one thread per connection |
| `src/g711.cpp` | G.711 µ-law/A-law conversion |
| `src/talk_core.cpp` | Talk request checks, TwoWayAudio parser, the talk session loop (no SDK) |
| `src/talk.cpp` | ISUP talk: `NET_ECMS_StartVoiceWithStmServer`, push, voice-link listener, frames both ways |
| `third_party/httplib.h` | cpp-httplib v0.18.3 (MIT), checksum in `httplib.h.sha256` |

## Tests

```bash
sh scripts/run-tests.sh     # builds the build stage, then compiles and runs every test in it
```

| Test | Covers | Needs |
|---|---|---|
| `events_test` | ISAPI XML/JSON and EHome alarm parsing, ring buffer, `/events` and `/events/stream` with a real HTTP client | nothing |
| `ws_talk_test` | SHA-1/base64/handshake (RFC 6455 vectors), frame codec, G.711, TwoWayAudio parser, talk request checks, whole talk sessions against a fake recorder over a real socket | nothing |
| `playback_time_test` | playback time parsing and struct layouts | SDK headers |
| `sdk_layout_test` | SDK struct offsets the events and talk code rely on; the alarm address written into the registration reply | SDK headers |
| `log_safe_test` | log lines: device-chosen text kept printable and cut to 32 characters; lines anyone can trigger before proving a key written once a minute per ID, with a cap over all IDs and bounded memory | nothing |

No test contacts a recorder. Playback, events and talk against a real recorder are not covered:
the first events log `event #n: ...`, and the first talk logs the recorder's codec and the size
and first bytes of its first audio frames (`talk audio from device ...`), since the SDK does not
document whether those frames carry a header.
