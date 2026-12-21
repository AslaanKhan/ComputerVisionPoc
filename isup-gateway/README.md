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
```

`/health` answers `{"ok":true,"playback":true}` when the playback listener is running; NVR
Viewer reads it to know whether recordings can be played through this gateway. At most 8
recordings play at once. Opens are serialised until the recorder links its upload (that is how
links are matched); a newer request for the same recorder and channel makes a waiting one give
up with 409. A viewer that falls behind pauses the recorder's upload (above 8 MB queued) and
resumes it below 2 MB.

Errors: 409 a playback replaced by a newer one, 400 a bad key list (the line number is given), 503 the recorder is not connected, 429 busy, 502 the recorder did not answer, 504 no picture
yet, 404 not supported, 403 refused, 401 wrong token.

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
| `tests/playback_time_test.cpp` | Time parsing and SDK struct layout checks (see Tests) |
| `src/snapshot.cpp` | One ffmpeg decoder per camera that keeps the latest keyframe as JPEG |
| `third_party/httplib.h` | cpp-httplib v0.18.3 (MIT), checksum in `httplib.h.sha256` |

## Tests

The time parsing and the SDK struct layouts the playback code relies on are checked by a small
program, built in the build stage (no recorder needed):

```bash
docker build --target build -t isup-gateway-build:local .
docker run --rm -v "$PWD:/g:ro" isup-gateway-build:local sh -c 'g++ -std=c++17 -Wall -Wextra -Werror -pthread \
  -I /opt/isup/include/hikvision -I /g/src /g/tests/playback_time_test.cpp /g/src/playback.cpp \
  -L /opt/isup/lib -lHCISUPCMS -lHCISUPStream -Wl,-rpath,/opt/isup/lib -Wl,--allow-shlib-undefined -o /tmp/t \
  && cd /opt/isup/lib && /tmp/t'          # prints "ok"
```

Playback against a real recorder is not covered by tests. The first playbacks log the data types
the recorder sends (`playback data (session N): type T ...`): the SDK header numbers them two ways.
