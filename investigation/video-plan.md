# CP Plus live video over Auto Connect: findings, design, experiments

Date: 21 Dec 2026. Device: CP-UNR-4K2041-V4 (DHI-NVR2108HS-4KS3), firmware 1.00.14.00.R, SDK port 25001.

Confidence: **High** = observed directly, more than once. **Medium** = observed once, or the observation is solid but its meaning is inferred. **Low** = hypothesis.

## 0. Status in one paragraph

We captured KVMS Pro Lite's live view through our TLS relay and decoded the whole live-view protocol. We then reproduced it **in pure Node, directly on the LAN** (no CP Plus software and no SDK): 1080p main stream and 640x360 sub stream, HEVC, decoding with zero errors in ffmpeg. The media arrives on a **second TCP connection that the client opens to the NVR** and identifies with the main session id plus a per-stream ConnectionID.

What remains for Auto Connect is one unknown: **how to get that second connection when the NVR is the one that dials**. That needs an experiment over a real Auto Connect session; we cannot answer it on a direct LAN session. See §5 and §7.

## 1. The live-view protocol (from the KVMS capture, reproduced live)

Source: `mitm/captures/2026-12-21T06-37-49-345Z/` (KVMS Pro Lite → relay 127.0.0.1:25001 → NVR, 06:38–06:41 UTC). Reproduced by `live_probe.mjs`.

### 1.1 Main session (unchanged from protocol.md)

The main session is the plaintext `ae 07 00 60` preamble, then TLS 1.2, then the `ae 05` realm/login, then `f6` JSON-RPC.

- The login reply carries `MediaEncrypt:2`.
- **Byte 29** of the login reply is the number of tries left before lockout: 5 after a success, 4→1 after failures. Bytes 8–9 are `00 08` on success and `01 00` on failure.
- The realm reply does **not** carry the counter, so the only way to check it is a login. (High)
- KVMS first tried a stock-SDK `a0 05` init on a separate socket. The NVR closed it, and KVMS then used `ae` (conn 1). This matches F22.

### 1.2 The new piece: `f4` text commands

The main connection (inside TLS) carries `f4` frames:

- **Header:** byte 0 = `0xf4`, payload length at offset 4, all other bytes zero. Replies have `f4 00 00 78`.
- **Payload:** `Key:Value\r\n` lines, then a blank line. This is Dahua's older "F4" text protocol. (High)

### 1.3 Steps to start one live stream (High: seen in the capture and reproduced 4×)

| # | Connection | Frame | Payload (all values observed) | Reply |
|---|---|---|---|---|
| 1 | main (TLS) | f4 | `TransactionID:n` `Method:AddObject` `ParameterName:Dahua.Device.Network.ControlConnection.Passive` `ConnectProtocol:0` | `FaultCode:OK` `IP:0.0.0.0` `Port:0` `ConnectionID:<id>` |
| 2 | **new TCP to the same port 25001**, plaintext (no preamble, no TLS) | f4 | `TransactionID:0` `Method:GetParameterNames` `ParameterName:Dahua.Device.Network.ControlConnection.AckSubChannel` `SessionID:<main session>` `ConnectionID:<id>` `Encrypt:0` | same fields + `FaultCode:OK` |
| 3 | main | f4 | `Method:GetParameterNames` `ParameterName:Dahua.Device.Network.Monitor.General` `channel:<0-based>` `state:1` `ConnectionID:<id>` `stream:<0 main / 1 sub>` `specifictype:0` (KVMS also sends `cipher:RPAC-128` `salt:<512 hex>`; **not needed**) | `FaultCode:OK` |
| 4 | sub | f4 | Only when cipher/salt were sent: `Method:Inform` `ParameterName:Private.Device.notifyMediaVK` `Encrypt:0` `Content:<base64>`. Without cipher/salt, nothing is sent. | – |
| 5 | sub | `bc` frames | media (§1.4) | – |
| 6 | main | f4 | same as step 3 with `state:0` | `FaultCode:OK` |
| – | both | `a1` (empty header) | keepalive about every 10 s; NVR answers `b1` | – |

Details:

- **How the media connection identifies itself:** it sends **no preamble, no login and no token**. It is only the f4 `AckSubChannel` with the main **SessionID** and the **ConnectionID** that the device handed out in step 1.
- **The `264 B` requests** on conns 7 and 8 are that 32-byte header + the 168-byte AckSubChannel text, plus a few 32-byte `a1` keepalives.
- **Which conns were which:**
  - Conns 7 and 8 were the two live views: channel 0 "Director Cabin 2" (ConnectionID 15450773) and channel 1 "Meeting Room 1" (15479341).
  - Conns 3–6 are four more sub-connections set up the same way right after login, one per channel 0–3. They go with `snapManager.attachFileProc {Channels:[n], Events:["All"], Transfer:["Realtime"], NeedData:true}`: an **event-snapshot data channel**, not live video. They carried only keepalives during the test.
- **The sub-connection can also be encrypted:** preamble + TLS, then the same AckSubChannel inside TLS, works too (`probe_tls_sub.mjs`, High). KVMS used plaintext.
- **Not in the capture:**
  - No sub-stream switch and no user snapshot. KVMS kept both live views open until the relay stopped.
  - We tested the sub stream ourselves instead: `stream:1` gives 640x360 HEVC at 25 fps (High).
  - The NVR also lists `snapManager.snapshot` and `MaxExtraStream:2`.
- **Other main-session traffic** is not needed for video:
  - `a4`/`b4` after login, then `23`/`e3`.
  - `68`/`69` per-channel queries.
  - `f8` with `AC.getCaps`.
  - Encrypted RPCs: `Security.getEncryptInfo`, `system.attachSec`, `system.multiSec`, `client.notifySec` (cipher RPAC-128).

### 1.4 Media framing (High)

- **Transport:** each frame is a 32-byte `bc` header + payload.
  - Header: length at 4, byte 8 = a per-connection index (0/1), bytes 14–15 = a sequence number.
  - Large packets are cut into 32768-byte pieces.
- **Payload:** a continuous stream of **"CPAV" packets**. This is exactly Dahua **DHAV** with the magic renamed: `CPAV` header, `cpav` trailer, the same field layout as ffmpeg `libavformat/dhav.c`.
  - Packet types: `0xfd` I-frame, `0xfc` P-frame, `0xf1` auxiliary.
  - Extensions: `0x81` codec+fps, `0x80` w/8,h/8, `0x88` 8 bytes.
- **Video:** **HEVC Main, Annex-B, not encrypted**.
  - Every I-frame carries VPS/SPS/PPS + IDR_W_RADL; the GOP is 50 frames.

| Stream | Resolution | fps | Rate seen |
|---|---|---|---|
| ch0 main | 1920x1080 (coded 1088) | 15 | ~1.1 Mbit/s |
| ch1 main | 1280x960 | 25 | low |
| ch0 sub | 640x360 | 25 | ~70 kbit/s |

- **Decode check** (ffmpeg 6.1.1 from `ffmpeg-static`):
  - Live probe ch0 main: 151/151 frames, 0 errors.
  - Captured ch0 60 s: 4 `cu_qp_delta` warnings around 6 frame-number gaps, which is KVMS-side loss.
  - ch1: 0 errors.

### 1.5 Getting the video to go2rtc (both verified offline)

- **(A) Own demux (recommended):** strip the `bc` headers, parse CPAV, and pipe the Annex-B payload to `ffmpeg -f hevc -i pipe:0 -c copy -f mpegts`. Alternatively serve raw HEVC and give go2rtc an `ffmpeg:` source with `#input=` set to `-f hevc`. Code: `cpav.mjs` (parser; unit tests in `test_cpav.mjs`).
- **(B) ffmpeg `dhav` demuxer:** strip `bc`, rename `CPAV`→`DHAV` and `cpav`→`dhav`, then `ffmpeg -f dhav -i pipe:0 -c copy -f mpegts`.
  - Verified from a pipe: ffmpeg detected HEVC 1280x960 and wrote MPEG-TS with timestamps. The demuxer exists since ffmpeg 4.2 (LGPL).
  - It gives timestamps for free, but needs the rename and is fragile on resync.
- **Recommendation:** use (A) and emit MPEG-TS with timestamps from the CPAV ms field, or let ffmpeg generate timestamps at the fps in the 0x81 extension. This matches the ISUP gateway pattern, where go2rtc pulls an HTTP stream with ffmpeg copy and H.265 passes through. Browsers without H.265 get the existing H.264 fallback.

## 2. External sources

The capture itself is the primary evidence. These sources only corroborate it.

- **huyin324/Dahua_NVR_Simulator** (GitHub; no licence: read only, nothing copied). It describes the same F4 flow: `ControlConnection.Passive` → `AckSubChannel` with SessionID/ConnectionID → `Monitor.General` → `notifyMediaVK` → `bc` frames with DHAV in 32 KiB pieces. Everything in it that we could check matched our device.
- **arthar360/TaniDVR** (GPL-3.0), `src/hlprotocol.c`: the older binary equivalent. `0xf1` on a new socket carries the main session id at [8..11]; `0x11` starts monitoring; media comes in `0xbc` frames. This shows the same "second socket identified by session id" design.
- **mcw0/DahuaConsole** (MIT): login and `f6` JSON only, no media.
- **FFmpeg `libavformat/dhav.c`** (LGPL-2.1+, since 4.2): the DHAV layout and codec ids (0x0c = HEVC).
- **AzhomeTech/dahua-rpc-api** (MIT): no JSON-RPC method streams video on the same connection; `media.getStreamUri` returns RTSP only.
- **go2rtc:** no Dahua private-protocol source. Its `dvrip` source is Xiongmai.
- **Auto register:** no public source describes how sub-connections are opened under auto register. Searched NetSDK manuals, DSS/ICC docs, CSDN (blocked) and GitHub; nothing found.

## 3. LAN probes run today (one login each, all read-only, nothing written to the recorder)

| Script | Result |
|---|---|
| `live_probe.mjs 192.168.1.5 0 0 10` | ch0 main: 10 s, 1.39 MB, 151 HEVC frames 1920x1080 → `scratch-video/live-ch0-s0.*`; decodes cleanly |
| `live_probe.mjs 192.168.1.5 0 1 5` | ch0 sub: 640x360 HEVC → `scratch-video/live-ch0-s1.*` |
| `probe_tls_sub.mjs` | sub-connection inside preamble+TLS: works |
| `probe_active.mjs` | `AddObject ControlConnection.Active/.Initiative/.Positive` (with our IP/port) → `FaultCode:Error`; `.Passive` with IP/Port → OK, but **the NVR did not dial us** (5 s wait, listener on 192.168.1.35:7010, firewall allows node) |
| `probe_readconfig.mjs` | `DVRIP.RegisterServer = {DeviceID:"NVR001", Enable:true, Servers:[{Address:"test8.logimeter.com", Port:7000}]}`. **`Servers` is an array**, so more than one entry is structurally possible. `RemotePreviewChannel` = 15, 16 |
| `probe_listmethods.mjs` / `probe_getters.mjs` | `DevRegServer.add/getList/del` exists (getList → error without params). `snapManager.snapshot` exists. `MediaTokenManager`, `MediaEncrypt`, `Nat` and `VirtualHostProxy` exist (getters → errors or caps only). RTSP config: port 554, RTP 20000–40000 |

Lockout incident:

- Between 06:40:46 and 06:41:52 UTC, the app's test suite reached the NVR through the relay. It made 4 wrong-password logins and the tries left fell to 1.
- The relay was stopped at once. The test suite now has a network guard.
- Our first login today with the correct credentials reported **5 tries left**, so the counter had reset. Since then, each probe used exactly one login.

## 4. What Auto Connect needs

Over Auto Connect the main session works as it does on the LAN: login, RPC and the `f4` commands on the socket the NVR dialled. The only gap is step 2: **we cannot open a TCP connection to the NVR**. So the NVR must open the media connection to us. Candidate mechanisms, most likely first:

- **H1 (Medium).** In auto-register mode the NVR itself dials the registration server again for each sub-connection.
  - Trigger: `AddObject ...Passive`, possibly answered with a different IP/Port, or a variant that errors on a direct session (e.g. `.Active` with IP/Port: it returned `Error` here, maybe only because this session is not a registered one).
  - The new socket would identify itself either by an f4 `AckSubChannel` sent by the NVR, or by a registration frame (`b4…`) with a different type field. We would then answer as we do on a registration socket (preamble, then TLS) and send AckSubChannel ourselves.
  - This is how Dahua platforms (DSS) show live video from auto-registered devices behind NAT; the open question is the exact trigger.
  - TaniDVR's `0xf1` and the simulator's `ControlConnection.Passive` naming both point to a "sub-connection bound by session id" design, which fits either direction.
- **H2 (Low–Medium).** A spare registration socket used as a sub-connection.
  - If the NVR keeps (or can be made to keep) more than one registration connection, for example with two `Servers` entries, we could take an idle registration socket, do the preamble+TLS, and send `AckSubChannel` instead of a login.
  - Today's result that the sub-connection works inside preamble+TLS makes this plausible.
- **H3 (Low).** Tunnelling: `VirtualHostProxy`, `Nat.*` (TURN) or `DevRegServer.add`.
  - These may provide another path, but there is no evidence for them, and `Nat` is the cloud P2P route. Keep this as a last resort.

**Our listener must change in any case.** Today `autoconnect.js` treats every inbound connection as a registration: it sends the preamble at once and waits for `be` + registration.

- A dial-back media connection could arrive at :7000, so the listener must first wait briefly (about 300–500 ms) to see whether the peer speaks.
- **Silent** → registration (current behaviour).
- **Speaks first** → classify by its first frame: `f4` AckSubChannel, or `b4` registration with a type field.
- In both cases, look up a pending `ConnectionID` → stream map.
- Unknown connections are logged (first 64 bytes, no secrets) and closed.

## 5. Architecture

### Options

- **(a) In the app.** Add a `src/cpplus/media.js` module to the existing CP Plus session code, and expose `/cpplus-live/<nvrId>/<streamId>` as MPEG-TS over HTTP, pulled by go2rtc exactly like the ISUP gateway's `/live/...`.
- **(b) A separate small service,** like the isup-gateway.

### Recommendation: (a), behind a feature flag (`NVR_APP_CPPLUS_VIDEO=1`, off by default)

- **The media connection is bound to the main session id.** The main Auto Connect session lives in the app process, because the NVR registers with a single listener. A separate service would have to take over the registration listener, which is a bigger change on test8, or be told the session id and run a second listener anyway.
- **No new container or port** is needed if the dial-back comes to :7000 (H1/H2). The ISUP gateway needed a separate service only because it wraps a vendor binary; we have none here.
- **The same code gives LAN-direct CP Plus recorders private-protocol video,** as an RTSP fallback.

### Components

1. `cpplus/f4.js`: f4 frame build and parse (pure, tested). `CpplusSession` dispatches `f4` replies by TransactionID, as it already does JSON ids.
2. `cpplus/media.js`:
   - `openLive(session, {channel, stream})`: AddObject → obtain sub socket → AckSubChannel → Monitor.General start; returns a Readable of Annex-B/MPEG-TS; `stop()` sends state:0.
   - Direct mode: dial host:sdkPort.
   - Auto Connect mode: register a pending ConnectionID and await the dial-back from the listener (§4).
   - Keepalive `a1` every 10 s on the sub socket.
3. `cpplus/cpav.js`: CPAV/DHAV demux (port of `investigation/cpav.mjs`).
4. HTTP route `/cpplus-live/:nvr/:stream`:
   - One device sub-connection per (nvr, stream), shared among viewers.
   - Stop it 30 s after the last viewer leaves.
   - Internal token, as the ISUP route has.
5. `nvr-service.streamAddress`: for `cpplus` + `registrationId`, return `ffmpeg:http://127.0.0.1:<port>/cpplus-live/...#input=...#video=copy` instead of `null`, only when the flag is set.
6. Leave test8's existing services untouched; the flag is off in its compose file until an approved rollout.

## 6. Security notes

- **Plaintext by default:** the KVMS-style media connection is plaintext TCP. Over Auto Connect that would put camera video on the internet unencrypted. Use the **preamble+TLS sub-connection** (proven on the LAN), or, if a dial-back has to be plaintext, investigate `Encrypt:1` / RPAC-128 (`MediaEncrypt.*`, `notifyMediaVK`) before rollout.
- **Login tries:** never let tests or retries log in against a real recorder. Read byte 29 of the login reply, and stop at 2 tries left.
- **No secrets in logs:** the relay and the probes mask login hashes and password-like fields. Credentials come only from env vars.

## 7. Experiments to confirm the Auto Connect unknowns (least invasive first)

### E-V0: done (approved; LAN; no recorder change)

KVMS capture and the pure-Node live stream (§1, §3).

### E-V1: flag-gated probe in the app on test8

- **Needs:** approval to **deploy to test8**. No recorder change.
- **Steps:**
  1. Build an image with `NVR_APP_CPPLUS_MEDIA_PROBE=1`.
  2. The Auto Connect listener waits 500 ms for the peer to speak. It logs every inbound connection: time, source, first 64 bytes, and the decoded `b4` registration header fields.
  3. An admin-only endpoint `POST /api/nvrs/:id/cpplus-media-probe` runs on the **registered** session:
     - `AddObject ...Passive` (log the reply; IP/Port may differ in auto-register mode);
     - then `Monitor.General` start on channel 0, sub stream, for 10 s;
     - then stop.
  4. Repeat with `.Active` + `IP:<test8 public IP>` `Port:7000`.
  5. Any new inbound connection from the NVR's IP within 10 s is treated as the candidate sub-connection: if it speaks first, log and answer; if silent, preamble+TLS, then `AckSubChannel` with SessionID/ConnectionID. Count `bc`/CPAV bytes received.
  6. Write a JSON result log. Video bytes are counted, not stored.
- **Risk:**
  - Low for the recorder: it only receives the same calls KVMS makes, plus one that errors.
  - The live Auto Connect session might drop, in which case the NVR re-registers within about 10 s.
  - The deploy itself carries the usual risk.
- **Undo:** redeploy the previous image tag, or unset the flag and restart the container.

### E-V2: second Auto Connect server pointing at this PC

- **Needs:** approval to **change a recorder setting**, and the PC on the office LAN (it is now). No test8 change.
- **Steps:**
  1. Save the current value (above).
  2. In the web UI (https://192.168.1.5 → Network → Register / Auto Connect), add server 2 = `192.168.1.35:7000`, or set `Servers` to `[test8, 192.168.1.35:7000]`.
  3. Run a LAN version of the app's listener (`investigation/` lab script) on :7000. Log in over the NVR's registration socket and run the same command set as E-V1. Iterate freely, since there is no deploy cycle.
  4. Also observe whether the NVR keeps both registrations at once. That is H2, and it tells us whether test8 keeps its session.
- **Risk:**
  - If the firmware uses only `Servers[0]`, nothing happens and nothing is harmed.
  - If it fails over between entries, test8 might briefly lose its session.
  - Putting this PC as entry 2 keeps test8 primary.
- **Undo:** restore the saved value: `{"DeviceID":"NVR001","Enable":true,"Servers":[{"Address":"test8.logimeter.com","Port":7000}]}`.
- **Off-site variant (ii):** if not at the office, point entry 2 at test8 on another port, with an SSH remote forward to this PC (`ssh -R 7001:localhost:7000 test8`). That also needs a small test8 change, an sshd `GatewayPorts` setting or a firewall rule, so it needs a test8 approval as well.

### E-V3: ground truth from KVMS in auto-register mode

- **Needs:** E-V2's setting change, plus the user at this PC.
- **Only if** E-V1/E-V2 don't find the trigger.
- **Precondition:** KVMS Pro Lite (a SmartPSS rebrand) must offer "Auto Register" when adding a device; check its Add Device dialog.
- **Steps for the user:**
  1. In KVMS → Device Manager → Add, choose **Auto Register**. Registration ID `NVR001`, user `admin` and the usual password; note the listen port KVMS shows, e.g. 9500.
  2. Tell us the port.
  3. We point recorder entry 2 at `192.168.1.35:7000`, where a **reverse-mode relay** listens. The NVR dials the relay; the relay dials KVMS:<port>. KVMS is the TLS client, and the relay terminates TLS in both directions. This needs a small extension of `mitm/relay.mjs`.
  4. Open live view on Director Cabin 2 for 20 s, then close it.
  5. We read the capture: every extra connection the NVR opens, and the commands on the main socket.
- **Risk:** the same as E-V2.
- **Undo:** the same as E-V2, and delete the device in KVMS.

## 8. Phased build plan (rough effort; 1 session ≈ one working block)

| Phase | Scope | Depends on | Effort |
|---|---|---|---|
| P1 | `f4.js`, `cpav.js`, `media.js` (direct mode), `/cpplus-live` route, go2rtc wiring, flag; tests with **synthetic** CPAV fixtures (no real video in the repo). Gives LAN-direct CP Plus video through the private protocol, with sub-connection preamble+TLS | nothing (all proven) | 1–1.5 sessions |
| P2 | Auto Connect dial-back: listener classification, pending ConnectionID map, timeouts, logs | E-V1 or E-V2 result | 1 session once the trigger is known; +1–2 if E-V3 is needed |
| P3 | Viewer fan-out, idle stop, reconnect, sub/main switch, snapshot (`snapManager.snapshot` or I-frame → JPEG via ffmpeg), audio (`f0` packets; codec unknown, check when a camera has a mic) | P1 | 1 session |
| P4 | Recordings playback (user request): likely the same sub-connection with a playback ParameterName. Capture KVMS playback through the existing relay (LAN, user clicks; no approvals beyond logins) | P1 | 1–2 sessions |
| P5 | Encryption over the internet (preamble+TLS dial-back, or RPAC-128 if a dial-back must be plaintext); rollout on test8 (deploy approval) | P2 | 0.5–1 session |

## 10. E-V2 results (approved; 21 Dec, 07:15–07:33 UTC)

### 10.1 Setting change: made, and still in place

- **Second entry not possible.** `configManager.setConfig` with `Servers:[test8, 192.168.1.35:7000]` returned `true`, but reading it back showed **only the test8 entry**. This firmware keeps one server.
- **Fallback (approved) applied at 07:18:21 UTC:** `Servers` set to `[{"Address":"192.168.1.35","Port":7000}]`. Every other DVRIP field was checked unchanged.
  - The NVR log records it as "Saved <Auto Connect> config … Server Address: test8.logimeter.com-->192.168.1.35".
- **test8 has lost its CP Plus connection.** Its session logged out at 12:48:14 IST, and the recorder will not dial test8 until this is restored.
- **Before:** `{"DeviceID":"NVR001","Enable":true,"Servers":[{"Address":"test8.logimeter.com","Port":7000}]}`
- **After:** `{"DeviceID":"NVR001","Enable":true,"Servers":[{"Address":"192.168.1.35","Port":7000}]}`
- **Backup:** `investigation/backup-RegisterServer-2026-12-21T07-15-43-449Z.json` (full DVRIP table; no credentials in it).
- **Undo** (from this PC on the LAN):
  `CPPLUS_USER=… CPPLUS_PASS=… node investigation/ac_setconfig.mjs restore investigation/backup-RegisterServer-2026-12-21T07-15-43-449Z.json`
  Or in the web UI: Network → Auto Connect / Register → Server Address `test8.logimeter.com`, port 7000 → Save.
- **Firewall:** no rule added. Windows already had inbound Allow rules for `node.exe` on the Public profile, and the NVR's dials to :7000 arrived. Nothing to remove.
- While no listener runs on this PC, the NVR redials 192.168.1.35:7000 about every 10 s and gets "refused". That is harmless.

### 10.2 What the NVR does on an Auto Connect dial (High)

- **Registration order:** if the platform stays silent, the NVR sends the `b4` registration (95 B, `NVR001`) **unprompted** after about 0.5 s. After our preamble it then sends the `be` reply.
  - So the order is `b4, be` when we wait, and `be, b4` when we send the preamble at once, as the app does.
  - **P2 note:** if the listener waits before speaking, `session.js` must pick the `b4` frame by its command byte, not take `frames[1]`.
- **Unanswered dials:** with no preamble, the NVR closes after 10 s and redials.
- **Held but not logged in:** after preamble + TLS with no login, the NVR re-sends `b4` inside TLS every ~30 s and closes after ~55 s.
- **One connection at a time:** while a session is logged in, the NVR **never** opens a second connection. Observed for 10 min.
- **Login over Auto Connect works as before.** The f4 protocol works on that session, and `AddObject …Passive` answers `OK`, `IP:0.0.0.0`, `Port:0`, `ConnectionID`.

### 10.3 What did not produce media over Auto Connect

| Try | Result |
|---|---|
| `Monitor.General` right after `AddObject` (no sub-connection attached) | `FaultCode:Error`; the NVR does not dial back |
| `AckSubChannel` sent on the registered (main) socket itself | the NVR says OK, then **closes that socket** (session gone) and re-registers 10 s later. Media cannot share the control socket. |
| Hold the first registration socket unlogged, use it as media for a session on a second one | the NVR never dials a second time while one is pending |
| LAN check (`probe_session_survival.mjs`): f4 or RPC from a never-logged-in socket with the session id | ignored; the sub-socket also dies when the control socket closes. Sessions and their media are bound to sockets. |
| `AddObject …Passive` `ConnectProtocol` 1/2/3/4 | 1 = UDP (`Port:25002`), 2 = multicast (`239.255.42.42:36666`, the DVRIP MCAST config), 3 = multicast + `NAKSvrPort`, 4 = Error. `Monitor.General` → Error for each over Auto Connect. No dials. |
| `AddObject` with `…ControlConnection.Active/Positive/Initiative/Reverse/Server`, with or without IP/Port/ServerIP/Address/ConnectionID | all `FaultCode:Error`; no dials |
| `GetParameterNames` on `Dahua.`, `Dahua.Device.` … prefixes (to list objects) | Error; no enumeration |

### 10.4 Incident: the recorder rebooted

- **When:** the NVR log shows "Shutdown 12:59:52" and "Reboot Flag: 0x01[0x68]", with services back at about 13:01:30 IST (07:30–07:32 UTC). The NVR clock runs about 7 s behind this PC.
- **Likely cause:** that is right after the AddObject grid above. I believe one of those unsupported variants most likely caused it, probably the multicast/RUDP `ConnectProtocol` 2/3 allocations or one of the unknown ParameterNames on the Auto Connect session.
- **After the reboot:** config intact (`RegisterServer` still → this PC), login fine (5 tries left), and the NVR already redials :7000.
- **Rule from now on:** **no more blind AddObject guessing** against this recorder.

### 10.5 Where this leaves Auto Connect video

- **What is still unknown:** the device-initiated sub-connection mechanism, which Dahua platforms must use for auto-registered devices behind NAT. It is not discoverable by safe guessing.
- **Ways to observe it:**
  1. **KVMS Pro Lite "Register Mode"** (E-V3). Its Add Device dialog has a "Register Mode:" field; whether it offers Auto Register is unconfirmed (its UI strings show no "Auto Register" label).
     - User check: KVMS → Device Manager → Add → look at the "Register Mode" choices.
     - If Auto Register (or Register/Auto Connect) is offered, note the port KVMS listens on.
     - We then run `mitm/rrelay.mjs 7000 127.0.0.1 <kvmsPort>` (built and self-tested: a symmetric TLS relay, whichever side sends the ClientHello is the TLS client). The user adds the device (ID `NVR001`, admin, usual password) and opens live view on Director Cabin 2 for 20 s. Every connection the NVR makes is logged decrypted.
  2. **Dahua SmartPSS** (free, the same SDK family; offers "Auto Register" when adding a device). The same capture, if KVMS can't. This needs the user to install it; observing traffic is allowed, decompiling is not.
  3. **"SDK in the middle"** with our licensed Dahua NetSDK 3.6.1 (`bridge/`).
     - The relay does the CP Plus preamble/TLS/login itself and answers the SDK's plaintext login. We then watch which command the SDK sends to open a sub-connection for an auto-registered device.
     - Needs no user, but it is several sessions of work and uncertain.
- **Recommendation:** option 1, then option 2. Each is about 30 min of the user's time.

## 9. Files

- **Analysis and probe scripts** in `investigation/`:
  - `cpav.mjs`, `test_cpav.mjs`, `analyze_media.mjs`
  - `cpplus_lab.mjs`, `live_probe.mjs`, `probe_active.mjs`, `probe_tls_sub.mjs`, `probe_readconfig.mjs`, `probe_listmethods.mjs`, `probe_getters.mjs`
- **Relay:** `mitm/relay.mjs`, `mitm/frames.mjs`, `mitm/selftest.mjs`, plus `mitm/cert.pem` and `mitm/key.pem` (throwaway self-signed cert).
- **Real-camera video (contains people; the user should decide whether to keep it):**
  - `mitm/captures/2026-12-21T06-37-49-345Z/` (131 MB): `conn7-n2c.bin` and `conn8-n2c.bin` are ~10 min of ch0/ch1 video. `capture.log` has the login hash masked, but realm/random and session ids are in clear.
  - `scratch-video/` (16 MB): `.h265`/`.ts`/`.bin` clips of ch0/ch1 and one 480-px still, `live-ch0-frame0.jpg`.
