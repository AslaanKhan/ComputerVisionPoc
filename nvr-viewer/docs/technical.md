# Technical deep dive

This explains how the CP Plus private protocol was reverse-engineered and made to work, the exact
wire format, the remote (Auto Connect) architecture, and the design decisions. The blow-by-blow
evidence lives in [`../investigation/`](../investigation/) (findings.md, protocol.md,
handshake-evidence.md); this is the readable narrative and the reference.

---

## 1. How the CP Plus protocol was identified and cracked

**The device.** CP Plus CP-UNR-4K2041-V4, firmware 1.00.14.00.R. CP Plus NVRs are rebranded
**Dahua** hardware, so the starting assumption was "it's a Dahua, use the Dahua tools."

**Dead end: the SDK.** The official Dahua NetSDK, pointed at the recorder, failed to log in. It
reported "login timeout," but a packet trace showed the recorder **accepting the TCP connection
and then closing it within milliseconds** — before any password was checked, and with nothing
written to the recorder's own log. So it was not a wrong password or a network problem; the
recorder was refusing the SDK's login at the handshake. Changing language or SDK wrapper could not
fix that, because they all drive the same native library the recorder was rejecting.

**The clue: a packet capture.** Running the recorder's *own* web plugin and capturing port 25001
side by side with the failing SDK showed the difference:

- The **working** client sent a 32-byte preamble beginning `ae …`, then immediately did a normal
  **TLS 1.2 handshake** (the recorder presented a "CP PLUS International" certificate).
- The **SDK** sent a different preamble (`a0 …`) as plaintext and no TLS, so the recorder dropped it.

So the login on this firmware is **TLS-wrapped, behind a specific 32-byte preamble**, and the stock
SDK does not send that preamble. We confirmed the stock SDK has no mode that produces it.

**Proving the transport.** A ~40-line Node client that sent the captured preamble and then did a
standard TLS handshake **completed the handshake** and received the recorder's certificate — with
no SDK at all. The same worked over the recorder's outbound **Auto Connect** socket. The transport
was solved; what remained was the login *inside* TLS.

**Seeing inside TLS (MITM of our own client).** The bytes inside TLS are encrypted, so to read them
we put a TLS-terminating relay on our own machine, between a CP Plus client (KVMS Pro) and the
recorder: the client connected to the relay (accepting its certificate), the relay re-encrypted to
the recorder, and logged the **decrypted** login in the middle. This is interception of our *own*
client, on our *own* device, for interoperability.

**The login, decrypted.** Inside TLS the client:
1. sends a realm request (`ae 05 …`), and the recorder replies with `Realm:Login to <realm>` and a
   `Random:<random>` value;
2. sends `<user>&&<64-hex-hash>`;
3. the recorder returns success and a session id.

The 64-hex hash is two concatenated MD5s. We recovered the exact formula from one captured
(realm, random, password → hash) sample (see §2). After login, the device is driven with JSON-RPC.

**Result.** A pure-Node client that performs preamble → TLS → login → JSON-RPC, verified directly
against the recorder: it reads the model, firmware, serial, channel list and camera status with no
CP Plus software and no SDK in the loop. That client is now a driver inside this app
([`src/cpplus/`](../src/cpplus/) and [`src/drivers/cpplus.js`](../src/drivers/cpplus.js)).

---

## 2. The wire protocol (reference)

Port **25001**, the recorder's private/SDK port. Full detail in
[`../investigation/protocol.md`](../investigation/protocol.md).

### Transport
1. **TCP connect.**
2. **Send the 32-byte `ae` preamble** in plaintext — this is what flips the port into TLS-login mode
   (`ae 07 00 60  00×20  04 02 00 01 00 00 2b 00`).
3. The recorder replies with a 32-byte `be …` header; consume it.
4. **TLS 1.2** as the client (self-signed device cert — do not verify it). Everything after is inside TLS.

### Framing (inside TLS)
Every message is a **32-byte header + payload**, payload length at **offset 4** (uint32 LE). Binary
login frames start `ae 05 …`; JSON-RPC frames start `f6 …` and carry a JSON body.

### Login
1. Send realm request (`ae 05` frame, no body).
2. Recorder replies `Realm:Login to <realm>\r\nRandom:<random>\r\n`.
3. Build the proof (all MD5, uppercase hex):
   ```
   gen2 = MD5(user : realm : password)          # realm includes the literal "Login to "
   H1   = MD5(user : random : gen2)
   H2   = MD5(user : random : gen1(password))    # gen1 = Dahua 8-char hash of MD5(password)
   body = user + "&&" + H1 + H2
   ```
4. Send the login frame with `body`. Response header byte 8–9 == `00 08` means success; the session
   id is at header bytes 16–19.

### Commands (after login)
JSON-RPC in `f6` frames: `magicBox.getDeviceType/…getSoftwareVersion/…getSerialNo`,
`LogicDeviceManager.getCameraState`, `configManager.getConfig`, and `global.keepAlive` to hold the
session open.

---

## 3. Remote access — Auto Connect (and why the ports are what they are)

A recorder at a normal site has **no public IP**: the internet provider hands out a shared address
(carrier-grade NAT). You cannot dial *into* such a recorder. CP Plus's **Auto Connect** solves this
the same way the manufacturer's cloud does, but pointed at **our** server: the recorder makes an
**outbound** TCP connection to a server address and port you configure, and keeps it open. We then
log in over that same connection.

![CP Plus Auto Connect settings](images/cpplus-autoconnect.png)

### Why TCP/IP, specifically?
The recorder's Auto Connect is a **raw TCP** client: it opens a TCP socket to `host:port` and speaks
the binary protocol from §2 over it. It is not HTTP and not a URL — so it cannot be put behind a web
server path, and it needs a real TCP port open to the internet. (That is also why the UI, which *is*
HTTP, can sit behind Apache at `/nvr`, but the Auto Connect port cannot.)

### Why port 7000?
7000 is **not special** — it is simply the number set in **both** places: the recorder's Auto
Connect "Port" field and our listener. They only have to match. We used 7000 because it is the CP
Plus default and was free on the server. Any free port works.

### How the app handles it
- The app runs an **Auto Connect listener** (default port 7000). When a recorder dials in, it sends
  the preamble, reads the recorder's **registration** (which carries its device ID, e.g. `NVR001`),
  logs in with the credentials you saved for that ID, and keeps the session alive.
- You add the recorder with that **Registration ID** and no address; the app uses the dialed-in
  session for all its requests.

---

## 4. Why not one listener for every brand?

A natural idea: "open port 7000 and accept *any* recorder — CP Plus, Hikvision, Prama, Dahua." It
does not work as a single generic acceptor, for concrete reasons:

- **Each brand speaks a different protocol on the dial-in connection.** CP Plus/Dahua Auto Connect
  is the `ae`-preamble + TLS + Dahua binary login from §2. Hikvision's equivalent is **ISUP /
  EHome** — a completely different binary protocol with its own registration packet and a
  pre-shared **encryption key** you set on the recorder. "Prama" recorders are Hikvision- or
  Dahua-platform OEMs, so they use whichever of those two their platform is. A raw TCP port cannot
  "understand" bytes; something has to implement each protocol.
- **They use different default ports and handshakes.** CP Plus dials 7000 and we drive the login;
  Hikvision ISUP dials 7660 and the recorder expects *its* key exchange. One number cannot be right
  for devices that disagree on the handshake.
- **The authentication models differ.** CP Plus uses a realm/random challenge with the account
  password; Hikvision ISUP uses a device ID plus a shared key. Different secrets, different flow.

**What is actually possible:** a single listener could *sniff the first bytes* of each incoming
connection and **route** it to the right brand handler (CP Plus bytes start `ae …`; ISUP has its own
signature). But each handler still has to be written per brand. In other words, "one port for all"
means "one port, several protocol implementations behind it" — not one magic acceptor. Today the app
implements the CP Plus handler itself (port 7000), and Hikvision ISUP is handled by the separate
[ISUP gateway](../../isup-gateway/README.md) on 7660/7661, built on Hikvision's SDK. A pure-Node
ISUP handler could replace the gateway later; [`scripts/isup-capture.js`](../scripts/isup-capture.js)
records a Hikvision registration for that work.

Each ISUP recorder has its own key, typed in the app with the recorder.
[`src/isup/key-sync.js`](../src/isup/key-sync.js) sends the list of `deviceId → key` to the gateway
(`PUT /devices/keys`) at start, after every add, edit or removal, and every 30 s, because the
gateway keeps keys in memory only.

So: the limitation is not the port — it is that **every brand is a different protocol**, and each one
is its own reverse-engineering and implementation job.

---

## 5. Does this work for every CP Plus recorder?

**Likely yes for Dahua-platform CP Plus NVRs that use this private protocol, but confirm each
firmware family once.** Reasoning:

- The **inner login** (realm/random, the two-MD5 hash, the JSON-RPC commands) is the **standard
  Dahua** scheme, shared across Dahua-platform devices. That part is not CP Plus-specific.
- The **CP Plus-specific** part is the transport: the `ae` preamble that gates TLS. That is what the
  stock SDK could not do and what this app does. It is consistent within the CP Plus firmware
  family we tested.
- **Unknowns across models:** older or much newer firmware could use a different preamble, a
  different port, or plaintext (no TLS). The app already handles the "no preamble / plaintext"
  Dahua case through the ordinary **Dahua (CGI)** brand, and the private-protocol brand for the
  TLS-gated case. A model that does neither would need a short capture to confirm, exactly as we
  did here.

Practically: try the **CP Plus / Dahua (private protocol)** brand first; if the login is not
TLS-gated, the **Dahua (CGI)** brand may already work. A model that rejects both is a new capture.

---

## 6. Adding several recorders, and seeing streams

- **Multiple recorders:** add as many as you like. Each gets its own session (direct ones keep a
  cached, kept-alive connection; remote ones use their own Auto Connect session keyed by
  Registration ID). They do not interfere.
- **Streams:** the camera list, status and device info come over the private protocol. **Live video**
  plays over **RTSP** through the bundled `go2rtc`, which works where the camera's RTSP port (554) is
  reachable — i.e. on the local network or a VPN.

### What works today, and what is left
- ✅ Local and **remote** connect, login, device info, channels, status (keepAlive holds the session).
- ✅ Live video over RTSP on the local network / VPN.
- ✅ **Hikvision at another site** (ISUP 5.0): control, pictures and live video, through the ISUP
  gateway ([`../../isup-gateway/README.md`](../../isup-gateway/README.md)). The H.265 video is passed
  to the browser unchanged; browsers without H.265 get an H.264 copy.
- 🧪 **Recordings (Hikvision)** — search what a camera recorded on a day (ISAPI
  `ContentMgmt/search`, tunnelled through the gateway for recorders at other sites) and play it
  back from any moment. Over ISUP the gateway asks the recorder to play by time and serves the
  upload at `/playback`; a recorder on the local network plays over RTSP
  (`/Streaming/tracks/<n>01`). Built and unit-tested; not yet tried against the real recorder.
  CP Plus recordings come later. API: `GET /api/nvrs/:id/recordings/support`,
  `GET /api/nvrs/:id/recordings?camera=5[,6…]&from=…&to=…` (recorder-clock times
  `YYYY-MM-DDTHH:MM:SS`, at most a day), `POST /api/nvrs/:id/playback {camera, start}` (a 3-hour
  play session; returns its go2rtc stream name) and `DELETE /api/nvrs/:id/playback/:stream`.
  For a CP Plus session, `GET /api/nvrs/:id/playback/:stream` says whether the recorder stopped it
  early (`stoppedEarly`, `stoppedAt`, `stoppedRate`); the page then plays on at 2× (then 1×).
  Sessions nobody watches are removed within about two minutes.
- ⏳ **CP Plus remote video** — carrying the video stream over the Auto Connect connection — is not built yet.
  RTSP (port 554) is not reachable through carrier NAT, so remote video needs the recorder's private
  *real-time stream* over the already-open Auto Connect session. That is the next reverse-engineering
  step (and needs a working camera to capture; on the test unit the cameras are currently offline).

---

## 7. Where the code lives

| Area | Files |
|---|---|
| Private-protocol primitives (framing, hash) | [`src/cpplus/protocol.js`](../src/cpplus/protocol.js) |
| Session (preamble → TLS → login → RPC, keepAlive) | [`src/cpplus/session.js`](../src/cpplus/session.js) |
| Session manager (cache, Auto Connect registry) | [`src/cpplus/manager.js`](../src/cpplus/manager.js) |
| Auto Connect listener (recorders dial in) | [`src/cpplus/autoconnect.js`](../src/cpplus/autoconnect.js) |
| Driver (device info, cameras, status) | [`src/drivers/cpplus.js`](../src/drivers/cpplus.js) |
| Hikvision / Prama (ISAPI) | [`src/drivers/hikvision.js`](../src/drivers/hikvision.js) |
| Dahua / CP Plus (CGI) | [`src/drivers/dahua.js`](../src/drivers/dahua.js) |
| ISUP gateway client (routes remote Hikvision through the gateway) | [`src/isup/gateway.js`](../src/isup/gateway.js), routing in [`src/nvr-service.js`](../src/nvr-service.js) |
| Per-recorder ISUP keys handed to the gateway | [`src/isup/key-sync.js`](../src/isup/key-sync.js) |
| ISUP gateway itself (C++, separate container) | [`../../isup-gateway/`](../../isup-gateway/README.md) |
| Recordings: search, play sessions, the page module | [`src/drivers/hikvision-recordings.js`](../src/drivers/hikvision-recordings.js), [`src/isapi/record-search.js`](../src/isapi/record-search.js), [`src/recordings/`](../src/recordings/), [`src/web/recording-routes.js`](../src/web/recording-routes.js), [`public/js/recordings/`](../public/js/recordings/) (mounted with `mountRecordings`; try it alone at `recordings-dev.html`) |
| Live video (go2rtc control, `/media` proxy) | [`src/media/go2rtc.js`](../src/media/go2rtc.js), [`src/web/media-proxy.js`](../src/web/media-proxy.js) |
| The wall (grid, views, pages, pause) | [`public/js/wall.js`](../public/js/wall.js), [`public/js/wall-state.js`](../public/js/wall-state.js), [`public/js/grid.js`](../public/js/grid.js), [`public/js/paused.js`](../public/js/paused.js) |
| Layouts (presets, drawn layouts, the editor) | [`public/js/shapes.js`](../public/js/shapes.js) (pure, also used by the server to check saved views), [`public/js/layout-menu.js`](../public/js/layout-menu.js), [`public/js/layout-editor.js`](../public/js/layout-editor.js) |
| Camera move and zoom (PTZ): per-brand commands, asking once and stopping safely | [`src/drivers/ptz.js`](../src/drivers/ptz.js), [`src/ptz-control.js`](../src/ptz-control.js), routes in [`src/web/routes.js`](../src/web/routes.js) |
| Hikvision recorder settings and camera setup (ISAPI writes) | [`src/drivers/hikvision-config.js`](../src/drivers/hikvision-config.js), [`src/drivers/hikvision-cameras.js`](../src/drivers/hikvision-cameras.js), [`src/isapi/xml-edit.js`](../src/isapi/xml-edit.js) |
| Tile tools (sound, picture zoom, move pad) and ability labels | [`public/js/tile-tools.js`](../public/js/tile-tools.js), [`public/js/abilities.js`](../public/js/abilities.js) |
| Web server, routing, base-path | [`src/app.js`](../src/app.js), [`src/server.js`](../src/server.js) |
| Deployment (Docker, Apache) | [`../Dockerfile`](../Dockerfile), [`../docker-compose.yml`](../docker-compose.yml), [`deploy/apache-nvr-viewer.conf`](../deploy/apache-nvr-viewer.conf) |

## 8. The server deployment, in brief

The app runs as a Docker container on a server with a public IP. Only the **Auto Connect port**
(7000) is exposed to the internet, so recorders can dial in, plus 7660/7661/7662 for the ISUP gateway
when Hikvision recorders at other sites are used. The **web UI** is published to the
server's localhost only and served to the internet by the existing Apache at `https://<host>/nvr/`
behind a login. Recorder credentials are stored in a Docker volume; the UI has no login of its own,
which is why there is a login in front of it.
